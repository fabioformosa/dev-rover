import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { STOPPED_BY_HUMAN } from "../../src/engine/engine.ts"
import type { RunEvent } from "../../src/engine/types.ts"
import { beaconLabel, beaconTitle, describeEvent, elapsed, firstActivity, Notifier, oneLine, ToolNotifier, workerNotices } from "../../src/plugin/notify.ts"

describe("session beacon", () => {
  it("keeps four icons and shows the detail only while the run works or waits", () => {
    assert.equal(beaconTitle("running", "ABC-1", "Wire the label", "review #2"), "⚙️ ABC-1 · review #2 · Wire the label")
    assert.equal(beaconTitle("waiting", "ABC-1", "Wire the label", "merge approval"), "🟥 ABC-1 · merge approval · Wire the label")
    assert.equal(beaconTitle("paused", "ABC-1", "Wire the label", "stopped"), "⏸️ ABC-1 · Wire the label")
    assert.equal(beaconTitle("done", "ABC-1", "Wire the label"), "✅ ABC-1 · Wire the label")
    assert.equal(beaconTitle("running", "ABC-1", undefined, "starting"), "⚙️ ABC-1 · starting")
  })

  it("shortens the work item title to six words", () => {
    assert.equal(beaconLabel("  Say   hello "), "Say hello")
    assert.equal(beaconLabel("Wire the shared label snapshot into sample order"), "Wire the shared label snapshot into…")
    assert.ok(beaconLabel("Averyveryverylongwordthatkeepsgoingandgoingandgoingforever").length <= 50)
  })

  it("maps run events to the four states", async () => {
    const titles: string[] = []
    const notifier = new Notifier({ session: { update: async ({ title }: { title: string }) => { titles.push(title) }, synthetic: async () => ({}) } } as never, "ses")
    notifier.label("ABC-1", "Say hello")
    const observe = notifier.observer("ABC-1")
    observe({ type: "step", step: "dev", turn: 1, phase: "pre-merge", leg: 1 })
    observe({ type: "step", step: "pullRequest", turn: 1, phase: "pre-merge", leg: 1 })
    observe({ type: "gate", action: "merge", approved: true })
    observe({ type: "stopped", reason: "checks failed", mainRed: true })
    observe({ type: "stopped", reason: STOPPED_BY_HUMAN, mainRed: false })
    observe({ type: "done" })
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(titles, [
      "⚙️ ABC-1 · development #1 · Say hello",
      "🟥 ABC-1 · pull request to merge · Say hello",
      "⚙️ ABC-1 · merge approved · Say hello",
      "🟥 ABC-1 · MAIN IS RED · Say hello",
      "⏸️ ABC-1 · Say hello",
      "✅ ABC-1 · Say hello",
    ])
  })
})

describe("card lines", () => {
  const line = (event: RunEvent) => describeEvent("ABC-1", event)

  it("names the turn the router picked a model for", () => {
    assert.equal(
      line({ type: "routed", role: "dev", name: "dev #2", layer: "eco", model: { providerID: "p", id: "cheap" }, reason: "small change", session: "ses_r" }),
      "  router: dev #2 → p/cheap (eco) — small change · router session ses_r",
    )
  })

  it("counts the development turns against their bound", () => {
    assert.equal(line({ type: "step", step: "dev", turn: 2, phase: "pre-merge", leg: 1, max: 3 }), "▸ ABC-1 · development, turn 2 of 3")
    assert.equal(line({ type: "step", step: "dev", turn: 1, phase: "post-merge", leg: 1, max: 2 }), "▸ ABC-1 · development, fix 1 of 2")
  })

  it("gives a reviewer's verdict, and the review's in a line of its own", () => {
    assert.equal(line({ type: "worker", role: "reviewer.code", name: "reviewer.code #1", model: "inherit", status: "DONE", review: { verdict: "NO-GO", mustFix: 2, notes: 1 } }), "  reviewer.code #1 → NO-GO · 2 MUST-FIX · 1 note")
    assert.equal(line({ type: "worker", role: "dev", name: "dev #1", model: { providerID: "p", id: "strong" }, status: "DONE", durationMs: 12 * 60_000 + 40_000 }), "  dev #1 → DONE (p/strong) · 12m 40s")
    assert.equal(line({ type: "review", verdict: "NO-GO", mustFix: 2, notes: 0, actionable: 2 }), "  ◆ review: NO-GO · 2 MUST-FIX · 0 notes → 2 to address")
    assert.equal(line({ type: "rework", name: "dev #2", turn: 2, max: 3, why: "2 MUST-FIX from the review" }), "  ↻ dev #2 of 3: 2 MUST-FIX from the review")
    assert.equal(line({ type: "rework", name: "dev #3 (alignment with main)", turn: 3, why: "merge conflict with main" }), "  ↻ dev #3 (alignment with main): merge conflict with main")
  })

  it("writes a turn shorter than a second as <1s, the duration a fast runner gives", () => {
    assert.equal(line({ type: "worker", role: "dev", name: "dev #1", model: "inherit", status: "DONE", durationMs: 120 }), "  dev #1 → DONE · <1s")
  })

  it("traces the checks: what runs, what fails with its log, what a fixer fixes", () => {
    assert.equal(line({ type: "checks-run", repo: "api", commands: ["npm run build", "npm test"], reused: ["lint"] }), "  running checks in api: npm run build · npm test")
    assert.equal(line({ type: "checks", repo: ".", results: [{ id: "lint", ok: true, blocking: true, reused: true }, { id: "test", ok: false, blocking: true, logPath: "/logs/test.log" }] }), "  checks: lint ✓ (unchanged, not run again) · test ✗ (log /logs/test.log)")
    assert.equal(line({ type: "check-fix", repo: ".", attempt: 1, max: 3, failing: ["test"] }), "  ✎ check-fixer #1 of 3: fixing test")
  })

  it("shows how long each check took, and names a timeout at its ceiling", () => {
    assert.equal(line({
      type: "checks", repo: ".", results: [
        { id: "test", ok: true, blocking: true, durationMs: 12 * 60_000 + 40_000 },
        { id: "lint", ok: true, blocking: true, reused: true, durationMs: 2_000 },
        { id: "e2e", ok: false, blocking: true, timedOut: true, timeoutMs: 45 * 60_000, durationMs: 45 * 60_000 },
      ],
    }), "  checks: test ✓ 12m 40s · lint ✓ 2s (unchanged, not run again) · e2e ✗ timed out after 45m")
    assert.equal(line({
      type: "checks", repo: ".", durationMs: 72_000,
      results: [{ id: "test", ok: true, blocking: true, durationMs: 70_000 }],
    }), "  checks: test ✓ 1m 10s · 1m 12s total")
  })

  it("names the branch of every push and links the pipeline while it runs", () => {
    assert.equal(line({ type: "publish", repo: ".", branch: "dev-rover/ABC-1", sha: "0123456789abcdef", why: "for the branch CI" }), "  ↑ pushed branch dev-rover/ABC-1 at 0123456789 — for the branch CI")
    assert.equal(line({ type: "push", repo: ".", branch: "main", sha: "0123456789abcdef", ok: true }), "  ↑ push to main: 0123456789 pushed")
    assert.equal(line({ type: "ci-wait", repo: ".", branch: "main", sha: "0123456789abcdef" }), "  ⏳ CI of main at 0123456789: waiting for the pipeline to start")
    assert.equal(line({ type: "ci-run", repo: ".", branch: "main", run: { name: "build", url: "https://ci.test/8" } }), "  ⏳ CI build of main: running — https://ci.test/8")
    assert.equal(line({ type: "ci", repo: ".", branch: "main", result: { result: "failure", url: "https://ci.test/8" } }), "  CI of main: ✗ failure — https://ci.test/8")
  })

  it("tells the worktree, the cleanup, the state of the work item and why the tracker is written", () => {
    assert.equal(line({ type: "workspace", repo: ".", path: "/wt/ABC-1", branch: "dev-rover/ABC-1", target: "main", action: "created" }), "  ⎇ worktree created: /wt/ABC-1 · branch dev-rover/ABC-1 (target main)")
    assert.equal(line({ type: "cleanup", repo: "api", removed: ["worktree /wt/ABC-1/api", "local branch dev-rover/ABC-1"] }), "  ⌫ cleanup in api: removed worktree /wt/ABC-1/api, local branch dev-rover/ABC-1")
    assert.equal(line({ type: "transition", to: "in_review", state: "In Review" }), "  tracker: ABC-1 → In Review")
    assert.equal(line({ type: "comment", marker: "Change request", why: "1 MUST-FIX from the review, for dev #2", url: "https://t/1" }), "  tracker: Change request comment — 1 MUST-FIX from the review, for dev #2 · https://t/1")
  })
})

describe("the live card", () => {
  it("forwards the same engine events to the compact status without changing the card", () => {
    const seen: Array<{ taskId: string; event: RunEvent }> = []
    const notifier = new ToolNotifier({ session: { update: async () => ({}), synthetic: async () => ({}) } } as never, "ses", async () => {}, {
      tick: 0, observe: (taskId, event) => seen.push({ taskId, event }),
    })
    const event: RunEvent = { type: "step", step: "checks", turn: 1, phase: "pre-merge", leg: 1 }
    notifier.observer("ABC-1")(event)
    assert.deepEqual(seen, [{ taskId: "ABC-1", event }])
    notifier.dispose()
  })

  function card() {
    let clock = 0
    const updates: Array<{ title: string; output: string }> = []
    const notifier = new ToolNotifier({ session: { update: async () => {}, synthetic: async () => ({}) } } as never, "ses", async (update) => { updates.push(update as never) }, {
      now: () => clock, tick: 0, quiet: 10 * 60_000,
    })
    return { notifier, updates, last: () => updates.at(-1)!, advance: (ms: number) => { clock += ms } }
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve))

  it("keeps the header on top, what runs now under it, and the log below", async () => {
    const c = card()
    c.notifier.header("ABC-1 · Say hello\nReady\n\n--legs=halt (default)")
    const observe = c.notifier.observer("ABC-1")
    observe({ type: "step", step: "dev", turn: 1, phase: "pre-merge", leg: 1, max: 3 })
    workerNotices(c.notifier, "ABC-1")({ type: "started", name: "dev #1", session: "ses_dev", model: "p/strong" })
    c.advance(12 * 60_000)
    c.notifier.beat()
    await settle()

    const { title, output } = c.last()
    const header = output.indexOf("ABC-1 · Say hello")
    const live = output.indexOf("▶ ABC-1 · development, turn 1 of 3 · 12 min")
    const log = output.indexOf("▸ ABC-1 · development, turn 1 of 3")
    assert.ok(header === 0 && live > header && log > live, output)
    assert.match(output, /▶ ABC-1 · development, turn 1 of 3 · 12 min\n▶ dev #1 working · p\/strong · session ses_dev · 12 min/)
    assert.match(output, /▸ ABC-1 · development, turn 1 of 3\n.*▶ dev #1 started · p\/strong · session ses_dev/)
    assert.equal(title, "dev #1 working · p/strong · session ses_dev · 12 min")
  })

  it("titles a card that has only its header with the work item, never with nothing", async () => {
    const c = card()
    c.notifier.header("ABC-1 · Say hello\nReady\n\n--legs=halt (default)")
    await settle()
    assert.equal(c.last().title, "ABC-1 · Say hello")
  })

  it("writes a line when the run has said nothing for a while, and clears what ended", async () => {
    const c = card()
    const observe = c.notifier.observer("ABC-1")
    observe({ type: "ci-wait", repo: ".", branch: "main", sha: "abc" })
    observe({ type: "ci-run", repo: ".", branch: "main", run: { name: "build", url: "https://ci.test/8" } })
    c.advance(11 * 60_000)
    c.notifier.beat()
    await settle()
    assert.match(c.notifier.lines.at(-1)!, /… CI build of main: running — https:\/\/ci\.test\/8: still going \(11 min\)$/)

    observe({ type: "ci", repo: ".", branch: "main", result: { result: "success" } })
    await settle()
    assert.doesNotMatch(c.last().output, /▶ CI/)
  })

  it("tells what happens inside a turn: a replayed check, a missing report, a coming stall", () => {
    const c = card()
    const tell = workerNotices(c.notifier, "ABC-1")
    tell({ type: "replayed", name: "dev #1", command: "npm test", at: "not a date" })
    tell({ type: "nudged", name: "dev #1", attempt: 1, max: 2 })
    tell({ type: "quiet", name: "dev #1", silentFor: 8 * 60_000, idle: 15 * 60_000 })
    tell({ type: "stalled", name: "dev #1", stall: { why: "idle", silentFor: 15 * 60_000 } })
    const stamp = new Date(0).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    const lines = c.notifier.lines.map((text) => {
      assert.ok(text.startsWith(`${stamp} `), text)
      return text.slice(stamp.length + 1)
    })
    assert.deepEqual(lines, [
      "↺ dev #1 ran `npm test` again on unchanged content: answered with its green result of not a date, not run again",
      "⚠ dev #1 ended without its JSON report: asked again (1 of 2)",
      "⚠ dev #1: nothing new for 8 min; it is interrupted after 15 min of silence",
      "■ dev #1 interrupted: nothing new for 15 min",
    ])
  })

  it("says durations the way a human reads them", () => {
    assert.equal(elapsed(30_000), "<1 min")
    assert.equal(elapsed(12 * 60_000), "12 min")
    assert.equal(elapsed(65 * 60_000), "1 h 05 min")
  })
})

describe("the durable log of a card", () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve))

  function card(previous: string[] = [], progress?: (update: Record<string, unknown>) => Promise<void>) {
    const written: string[] = []
    const log = {
      // eslint-disable-next-line sonarjs/publicly-writable-directories -- This is a fake display path; the test writes nothing to disk.
      path: "/tmp/dev-rover/runs/ABC-1.log",
      write: (line: string) => { written.push(line) },
      tail: (count: number) => previous.slice(-count),
    }
    const updates: Array<{ title: string; output: string }> = []
    const report = progress ?? (async (update: Record<string, unknown>) => { updates.push(update as never) })
    const notifier = new ToolNotifier({ session: { update: async () => {}, synthetic: async () => ({}) } } as never, "ses",
      report as never, { now: () => 0, tick: 0, log })
    return { notifier, written, updates, last: () => updates.at(-1)! }
  }

  it("appends every line to the file and names the file in the header", async () => {
    const c = card()
    c.notifier.header("ABC-1 · Say hello\n--legs=halt (default)")
    const observe = c.notifier.observer("ABC-1")
    observe({ type: "step", step: "checks", turn: 1, phase: "pre-merge", leg: 1 })
    observe({ type: "checks-run", repo: ".", commands: ["npm test"], reused: [] })
    await settle()
    assert.match(c.last().output, /Log: `\/tmp\/dev-rover\/runs\/ABC-1\.log`/)
    assert.equal(c.written.length, 2, JSON.stringify(c.written))
    assert.match(c.written[0]!, /▸ ABC-1 · checks$/)
    assert.match(c.written[1]!, /running checks: npm test$/)
  })

  it("opens a resumed card with the tail of the previous turn, and does not write it again", async () => {
    const c = card(["▸ ABC-1 · checks", "  running checks: npm test"])
    c.notifier.seed(["▸ ABC-1 · checks", "  running checks: npm test"])
    await settle()
    assert.match(c.last().output, /… the previous turn, from `\/tmp\/dev-rover\/runs\/ABC-1\.log`/)
    assert.match(c.last().output, /▸ ABC-1 · checks/)
    assert.deepEqual(c.written, [])
  })

  it("names a card that cannot be updated instead of staying silent", async () => {
    const errors: string[] = []
    const original = console.error
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")) }
    try {
      const c = card([], async () => { throw new Error("progress refused") })
      c.notifier.header("ABC-1 · Say hello")
      await settle()
      await settle()
      assert.match(errors.join("\n"), /the card could not be updated: Error: progress refused/)
    } finally {
      console.error = original
    }
  })
})

describe("the acknowledgement of a command", () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve))

  /** A notifier over a session that records every line, notice and title. */
  function recorder() {
    const lines: string[] = []
    const titles: string[] = []
    const ctx = {
      session: {
        synthetic: async ({ text }: { text: string }) => { lines.push(text) },
        update: async ({ title }: { title: string }) => { titles.push(title) },
      },
    } as never
    return { notifier: new Notifier(ctx, "ses"), lines, titles }
  }

  it("says the invocation and its first activity at once, in the line and in the title", async () => {
    const r = recorder()
    const ack = r.notifier.acknowledge("/dev-rover bot", "reading the installed package", { tick: 0 })
    await ack.ready()
    ack.done()
    await settle()

    assert.deepEqual(r.lines, ["▸ /dev-rover bot · reading the installed package"])
    assert.equal(r.titles[0], "/dev-rover bot · reading the installed package")
  })

  it("posts each later step with the activity alone, and the title follows it", async () => {
    const r = recorder()
    const ack = r.notifier.acknowledge("/dev-rover plan ABC-1", "resolving the project", { tick: 0 })
    await ack.ready()
    ack.step("reading the work item")
    await settle()

    assert.deepEqual(r.lines, [
      "▸ /dev-rover plan ABC-1 · resolving the project",
      "  · reading the work item",
    ])
    assert.equal(r.titles.at(-1), "/dev-rover plan ABC-1 · reading the work item")
    ack.done()
  })

  it("writes one line after ten silent minutes, and again only after a new line and ten more", async () => {
    let clock = 0
    const r = recorder()
    const ack = r.notifier.acknowledge("/dev-rover doctor", "checking the project", { now: () => clock, tick: 0 })
    await ack.ready()

    clock += 9 * 60_000
    ack.beat()
    await settle()
    assert.equal(r.lines.length, 1, "nine minutes are not yet a silence")

    clock += 60_000
    ack.beat()
    await settle()
    assert.equal(r.lines.at(-1), "checking the project: still going (10 min)")

    clock += 5 * 60_000
    ack.beat()
    await settle()
    assert.equal(r.lines.length, 2, "the line is not repeated before ten more silent minutes")

    clock += 5 * 60_000
    ack.beat()
    await settle()
    assert.equal(r.lines.at(-1), "checking the project: still going (20 min)")

    await ack.step("reading the work item")
    clock += 10 * 60_000
    ack.beat()
    await settle()
    assert.equal(r.lines.at(-1), "reading the work item: still going (10 min)", "a new line starts a new silent stretch")

    ack.done()
    const count = r.lines.length
    clock += 60 * 60_000
    ack.beat()
    await settle()
    assert.equal(r.lines.length, count, "nothing is posted after done()")
  })

  it("drops a line that waits for a closing turn when the reply lands first", async () => {
    let clock = 0
    const lines: string[] = []
    const titles: string[] = []
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const ctx = {
      session: {
        synthetic: async ({ text }: { text: string }) => { lines.push(text) },
        update: async ({ title }: { title: string }) => { titles.push(title) },
      },
    } as never
    class GatedNotifier extends Notifier {
      override async settle(): Promise<void> {
        await gate
      }
    }
    const ack = new GatedNotifier(ctx, "ses").acknowledge("/dev-rover doctor", "checking the project", {
      tick: 0, now: () => clock, previousTitle: "My setup",
    })

    clock += 10 * 60_000
    ack.beat()
    await settle()
    ack.done()
    release()
    await settle()
    await settle()

    assert.deepEqual(lines, [], "nothing is posted after the reply")
    assert.equal(titles.at(-1), "My setup", "a waiting beat does not take the title back after the reply")
  })

  it("puts back the title it replaced when the command is over", async () => {
    const r = recorder()
    const ack = r.notifier.acknowledge("/dev-rover init", "generating the starter configuration", { tick: 0, previousTitle: "My setup" })
    await ack.ready()
    await settle()
    ack.done()
    await settle()

    assert.deepEqual(r.titles, ["/dev-rover init · generating the starter configuration", "My setup"])
  })

  it("waits for the first line before the step it announces, and never wakes the model", async () => {
    const admitted: Array<{ text: string; resume?: boolean }> = []
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const ctx = {
      session: {
        synthetic: async (input: { text: string; resume?: boolean }) => { await gate; admitted.push(input) },
        update: async () => ({}),
      },
    } as never
    const ack = new Notifier(ctx, "ses").acknowledge("/dev-rover doctor", "starting the check", { tick: 0 })
    let started = false
    const running = ack.ready().then(() => { started = true })
    await settle()
    assert.equal(started, false, "ready waits until the line is in the session")

    release()
    await running
    assert.equal(admitted.length, 1)
    assert.equal(admitted[0]?.resume, false, "a notice never wakes the model")
    ack.done()
  })

  it("gives every command a first activity, help and config included", async () => {
    assert.equal(firstActivity({ kind: "help" }), "showing help")
    assert.equal(firstActivity({ kind: "config" }), "reading the configuration")
    assert.equal(firstActivity({ kind: "bot" }), "reading the installed package")
    assert.equal(firstActivity({ kind: "doctor" }), "starting the check")
    assert.equal(firstActivity({ kind: "plan", task: "ABC-1" }), "starting the plan")
    assert.equal(firstActivity({ kind: "explore", source: { kind: "idea" } }), "starting the exploration")
    assert.equal(firstActivity({ kind: "init" }), "preparing the starter configuration")
    assert.equal(firstActivity({ kind: "capture", description: "one item" }), "recording the work item")
    assert.equal(firstActivity({ kind: "run", task: "ABC-1", overrides: [], yes: false }), "preparing the run")
    assert.equal(firstActivity({ kind: "resume", task: "ABC-1", overrides: [] }), "resuming the run")
  })
})

describe("the run's stage lines", () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve))

  it("maps every stage to a single line, stop and done included", () => {
    const stages: RunEvent[] = [
      { type: "step", step: "setup", turn: 1, phase: "pre-merge", leg: 1 },
      { type: "step", step: "dev", turn: 1, phase: "pre-merge", leg: 1 },
      { type: "step", step: "checks", turn: 1, phase: "pre-merge", leg: 1 },
      { type: "step", step: "review", turn: 1, phase: "pre-merge", leg: 1 },
      { type: "step", step: "merge", turn: 1, phase: "pre-merge", leg: 1 },
      { type: "step", step: "push", turn: 1, phase: "pre-merge", leg: 1 },
      { type: "step", step: "ci", turn: 1, phase: "pre-merge", leg: 1 },
      { type: "step", step: "release", turn: 1, phase: "pre-merge", leg: 1 },
      { type: "step", step: "close", turn: 1, phase: "pre-merge", leg: 1 },
      { type: "checks-run", repo: ".", commands: ["npm test"], reused: [] },
      { type: "checks", repo: ".", results: [{ id: "test", ok: true, blocking: true }] },
      { type: "review", verdict: "GO", mustFix: 0, notes: 0, actionable: 0 },
      { type: "gate", action: "merge", approved: true },
      { type: "merge", repo: ".", result: { kind: "fast-forward", sha: "abc123" } },
      { type: "push", repo: ".", branch: "main", sha: "abc123", ok: true },
      { type: "ci-wait", repo: ".", branch: "main", sha: "abc123" },
      { type: "ci-run", repo: ".", branch: "main", run: { name: "build", url: "https://ci.test/8" } },
      { type: "ci", repo: ".", branch: "main", result: { result: "success" } },
      { type: "release", repo: ".", publication: { status: "published", summary: "1.0.0", artifacts: [] } },
      { type: "transition", to: "in_review", state: "In Review" },
      { type: "stopped", reason: "checks failed", mainRed: false, action: "fix the test" },
      { type: "done" },
    ]
    for (const event of stages) {
      const line = describeEvent("ABC-1", event)
      assert.ok(line, `no line for ${event.type}`)
      const single = oneLine(line)
      assert.ok(single.length > 0, `empty line for ${event.type}`)
      assert.doesNotMatch(single, /\n/, `line not single: ${JSON.stringify(line)}`)
    }
    const stop = oneLine(describeEvent("ABC-1", { type: "stopped", reason: "checks failed", mainRed: false, action: "fix the test" })!)
    assert.match(stop, /Next: fix the test/)
    assert.match(stop, /Resume with `\/dev-rover resume ABC-1`/)
  })

  it("posts each stage line to the session, and keeps the stage lines, the worker notices and a silence on the card", async () => {
    let clock = 0
    const sessionLines: string[] = []
    const ctx = { session: { update: async () => ({}), synthetic: async ({ text }: { text: string }) => { sessionLines.push(text) } } } as never
    const card = new ToolNotifier(ctx, "ses", async () => {}, { tick: 0, now: () => clock })
    const observe = card.observer("ABC-1")
    const stages: RunEvent[] = [
      { type: "step", step: "dev", turn: 1, phase: "pre-merge", leg: 1 },
      { type: "review", verdict: "GO", mustFix: 0, notes: 0, actionable: 0 },
      { type: "gate", action: "merge", approved: true },
      { type: "merge", repo: ".", result: { kind: "fast-forward", sha: "abc123" } },
      { type: "ci-run", repo: ".", branch: "main", run: { name: "build", url: "https://ci.test/8" } },
    ]
    for (const event of stages) observe(event)
    workerNotices(card, "ABC-1")({ type: "started", name: "dev #1", session: "ses_dev", model: "p/strong" })
    await settle()
    clock += 11 * 60_000
    card.beat()
    await settle()

    assert.deepEqual(sessionLines, [
      "▸ ABC-1 · development, turn 1",
      "◆ review: GO · 0 MUST-FIX · 0 notes → on to the merge",
      "merge gate: approved",
      "merge: fast-forward abc123",
      "⏳ CI build of main: running — https://ci.test/8",
      "▶ dev #1 started · p/strong · session ses_dev",
    ])
    assert.ok(card.lines.some((text) => text.includes("development")), "the card keeps the stage lines")
    assert.ok(card.lines.some((text) => text.includes("dev #1 started")), "the worker notice stays on the card")
    assert.match(card.lines.at(-1)!, /still going \(11 min\)$/, "the silence line stays on the card")
    assert.ok(!sessionLines.some((text) => text.includes("still going")), "the silence line stays off the session")
    card.dispose()
  })

  it("redacts the values a run resolved from the session line, never from the card", async () => {
    const sessionLines: string[] = []
    const ctx = { session: { update: async () => ({}), synthetic: async ({ text }: { text: string }) => { sessionLines.push(text) } } } as never
    const card = new ToolNotifier(ctx, "ses", async () => {}, { tick: 0, now: () => 0, redact: (text) => text.replace("ABC-1", "ABC-***") })
    card.observer("ABC-1")({ type: "step", step: "dev", turn: 1, phase: "pre-merge", leg: 1 })
    await settle()

    assert.deepEqual(sessionLines, ["▸ ABC-*** · development, turn 1"])
    assert.ok(card.lines.some((text) => text.includes("▸ ABC-1 · development, turn 1")))
    card.dispose()
  })

  it("waits for the queued session lines when the run flushes them before its closing card", async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const sessionLines: string[] = []
    const ctx = { session: { update: async () => ({}), synthetic: async ({ text }: { text: string }) => { await gate; sessionLines.push(text) } } } as never
    const card = new ToolNotifier(ctx, "ses", async () => {}, { tick: 0, now: () => 0 })
    card.stage("▸ ABC-1 · checks")
    let flushed = false
    const pending = card.flush().then(() => { flushed = true })
    await settle()
    assert.equal(flushed, false, "flush waits for the line")

    release()
    await pending
    assert.deepEqual(sessionLines, ["▸ ABC-1 · checks"])
    card.dispose()
  })
})
