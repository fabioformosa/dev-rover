import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { progressOf, Watchdog, type Stall } from "../../src/plugin/watchdog.ts"

const MINUTE = 60_000
const IDLE = 15 * MINUTE
const CEILING = 6 * 60 * MINUTE

/** A session whose messages the test writes, and a clock the test moves: no real time in the way. */
function harness() {
  let clock = 0
  let messages: Array<Record<string, unknown>> = []
  let stall: Stall | undefined
  const watchdog = new Watchdog({
    sessionID: "ses_1",
    session: { context: async () => messages },
    idle: IDLE,
    ceiling: CEILING,
    now: () => clock,
    onStall: (found) => (stall = found),
  })
  return {
    watchdog,
    stall: () => stall,
    advance(ms: number) {
      clock += ms
    },
    /** The model writes a new message: progress. */
    say(id: string, text: string) {
      messages = [...messages, { id, type: "assistant", time: { streamed: clock }, content: [{ type: "text", text }] }]
    },
    /** A tool opens, and later closes: while it runs the session is working, not silent. */
    tool(status: "running" | "completed") {
      messages = [...messages, { id: "call", type: "assistant", time: { streamed: clock }, content: [{ type: "tool", id: "t1", state: { status } }] }]
    },
  }
}

describe("the turn watchdog", () => {
  it("leaves a turn that keeps producing alone", async () => {
    const h = harness()
    h.watchdog.start()
    for (let turn = 0; turn < 20; turn++) {
      h.advance(10 * MINUTE)
      h.say(`m${turn}`, `step ${turn}`)
      await h.watchdog.tick()
    }
    h.watchdog.stop()
    assert.equal(h.stall(), undefined)
  })

  it("counts a running tool as work, however silent and however long", async () => {
    const h = harness()
    h.watchdog.start()
    h.tool("running")
    for (let step = 0; step < 12; step++) {
      h.advance(10 * MINUTE)
      await h.watchdog.tick()
    }
    assert.equal(h.stall(), undefined)
    h.watchdog.stop()
  })

  it("stops a turn that says nothing for the idle window", async () => {
    const h = harness()
    h.watchdog.start()
    h.say("m1", "working")
    await h.watchdog.tick()
    h.advance(IDLE - MINUTE)
    await h.watchdog.tick()
    assert.equal(h.stall(), undefined)
    h.advance(2 * MINUTE)
    await h.watchdog.tick()
    assert.deepEqual(h.stall(), { why: "idle", silentFor: IDLE + MINUTE })
    h.watchdog.stop()
  })

  it("starts the idle clock again when the silence ends", async () => {
    const h = harness()
    h.watchdog.start()
    h.say("m1", "one")
    await h.watchdog.tick()
    h.advance(10 * MINUTE)
    h.say("m2", "two")
    await h.watchdog.tick()
    h.advance(10 * MINUTE)
    await h.watchdog.tick()
    assert.equal(h.stall(), undefined)
    h.watchdog.stop()
  })

  it("ends a turn that works past the ceiling", async () => {
    const h = harness()
    h.watchdog.start()
    for (let turn = 0; turn < 12; turn++) {
      h.advance(30 * MINUTE)
      h.say(`m${turn}`, "step")
      await h.watchdog.tick()
    }
    assert.deepEqual(h.stall(), { why: "ceiling", after: CEILING })
    h.watchdog.stop()
  })

  it("does not mistake an unreadable session for a stalled one", async () => {
    let calls = 0
    const watchdog = new Watchdog({
      sessionID: "ses_1",
      session: { context: async () => { calls++; throw new Error("session not found") } },
      idle: IDLE,
      ceiling: CEILING,
      now: () => IDLE * 10,
      onStall: () => assert.fail("a session that cannot be read is not a stall"),
    })
    await watchdog.tick()
    assert.equal(calls, 1)
  })

  it("reports one stall only, whatever the interval keeps doing", async () => {
    let clock = 0
    const stalls: Stall[] = []
    const watchdog = new Watchdog({
      sessionID: "ses_1",
      session: { context: async () => [{ id: "m1", type: "assistant", content: [{ type: "text", text: "same" }] }] },
      idle: IDLE,
      ceiling: CEILING,
      now: () => clock,
      onStall: (found) => stalls.push(found),
    })
    clock = IDLE
    await watchdog.tick()
    clock = IDLE * 2
    await watchdog.tick()
    clock = IDLE * 3
    await watchdog.tick()
    assert.equal(stalls.length, 1)
  })

  it("warns once when the silence reaches half the idle window, and again after new progress", async () => {
    let clock = 0
    let messages = [{ id: "m1", type: "assistant", content: [{ type: "text", text: "one" }] }]
    const quiet: number[] = []
    const watchdog = new Watchdog({
      sessionID: "ses_1",
      session: { context: async () => messages },
      idle: IDLE,
      ceiling: CEILING,
      now: () => clock,
      onStall: () => {},
      onQuiet: (silentFor) => quiet.push(silentFor),
    })
    await watchdog.tick()
    clock = 8 * MINUTE
    await watchdog.tick()
    clock = 9 * MINUTE
    await watchdog.tick()
    assert.deepEqual(quiet, [8 * MINUTE])
    messages = [...messages, { id: "m2", type: "assistant", content: [{ type: "text", text: "two" }] }]
    await watchdog.tick()
    clock = 17 * MINUTE
    await watchdog.tick()
    assert.deepEqual(quiet, [8 * MINUTE, 8 * MINUTE])
  })
})

describe("progressOf", () => {
  it("distinguishes malformed object-valued message identifiers", () => {
    const first = progressOf([{ id: { sequence: 1 }, content: [] }])
    const second = progressOf([{ id: { sequence: 2 }, content: [] }])
    assert.notEqual(first.key, second.key)
  })

  it("changes its key when the session produces something", () => {
    const one = progressOf([{ id: "m1", type: "assistant", content: [{ type: "text", text: "a" }] }])
    const two = progressOf([{ id: "m1", type: "assistant", content: [{ type: "text", text: "ab" }] }])
    assert.notEqual(one.key, two.key)
    assert.equal(one.tool, false)
  })

  it("marks a tool that is still running", () => {
    const running = progressOf([{ id: "m1", type: "assistant", content: [{ type: "tool", id: "t", state: { status: "running" } }] }])
    const done = progressOf([{ id: "m1", type: "assistant", content: [{ type: "tool", id: "t", state: { status: "completed" } }] }])
    assert.equal(running.tool, true)
    assert.equal(done.tool, false)
  })

  it("is stable when nothing changed", () => {
    const messages = [{ id: "m1", type: "assistant", content: [{ type: "text", text: "same" }] }]
    assert.equal(progressOf(messages).key, progressOf(messages).key)
  })
})
