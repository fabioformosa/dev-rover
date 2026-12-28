import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { ShellChecks } from "../../src/adapters/checks.ts"
import { ConfigError } from "../../src/config/index.ts"
import { resumeRun, startRun } from "../../src/engine/engine.ts"
import type { CheckResult } from "../../src/engine/types.ts"
import { done, findings, go, harness, mustFix, testConfig } from "../support/fakes.ts"
import { tempDir } from "../support/temp.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE

function checksEvents(h: ReturnType<typeof harness>): CheckResult[][] {
  return h.events.filter((event) => event.type === "checks").map((event) => event.results)
}

describe("checks — per-check ceiling", { concurrency: true }, () => {
  it("kills a slow check at its own ceiling and reports the timeout with its duration", async () => {
    const dir = tempDir("dev-rover-checks-timeout-")
    const logDir = path.join(dir, "logs")
    mkdirSync(logDir)
    const checks = new ShellChecks({ logDir })
    const workspace = { repo: ".", path: dir, branch: "dev-rover/43-timeouts", baseSha: "base" }

    const results = await checks.run(workspace, [
      { id: "slow", run: 'node -e "setTimeout(()=>{}, 60000)"', timeout: "1s" },
      { id: "fast", run: 'node -e "console.log(1)"' },
    ])

    const slow = results.find((result) => result.id === "slow")!
    const fast = results.find((result) => result.id === "fast")!
    assert.equal(slow.ok, false)
    assert.equal(slow.timedOut, true)
    assert.equal(slow.timeoutMs, 1_000)
    assert.ok(slow.durationMs !== undefined && slow.durationMs >= 900, `duration ${slow.durationMs}`)
    assert.match(slow.tail!, /slow timed out after 1s and was killed/)
    assert.equal(fast.ok, true, "only the check with its own ceiling is killed")
    assert.ok(fast.durationMs !== undefined)
  })

  it("applies the engine's resolved ceiling over a check's own timeout", async () => {
    const dir = tempDir("dev-rover-checks-resolved-")
    const logDir = path.join(dir, "logs")
    mkdirSync(logDir)
    const checks = new ShellChecks({ logDir })
    const workspace = { repo: ".", path: dir, branch: "dev-rover/43-resolved", baseSha: "base" }

    const results = await checks.run(
      workspace,
      [{ id: "slow", run: 'node -e "setTimeout(()=>{}, 60000)"', timeout: "60s" }],
      { slow: 1_000 },
    )

    const slow = results.find((result) => result.id === "slow")!
    assert.equal(slow.ok, false)
    assert.equal(slow.timedOut, true)
    assert.equal(slow.timeoutMs, 1_000)
    // Killing the process tree on Windows goes through taskkill, which can take seconds under load;
    // the 30 s upper bound still separates the resolved 1 s ceiling from the check's own 60 s timeout.
    assert.ok(slow.durationMs !== undefined && slow.durationMs >= 900 && slow.durationMs < 30_000, `duration ${slow.durationMs}`)
  })

  it("resolves the flag over the check's own timeout over the run default", async () => {
    const withBoth = harness({
      config: testConfig((config) => {
        config.run.check_timeout = "10m"
        config.checks = [
          { id: "a", run: "npm run a", timeout: "45m" },
          { id: "b", run: "npm run b" },
        ]
      }),
    })
    withBoth.deps.checkTimeoutFlag = "2h"
    const flagged = await startRun(withBoth.deps, "ABC-1")
    assert.equal(flagged.status, "done")
    assert.deepEqual(withBoth.checks.timeouts[0], { a: 2 * HOUR, b: 2 * HOUR })
    assert.equal(flagged.check_timeout_flag, "2h")

    const plain = harness({
      config: testConfig((config) => {
        config.run.check_timeout = "10m"
        config.checks = [
          { id: "a", run: "npm run a", timeout: "45m" },
          { id: "b", run: "npm run b" },
        ]
      }),
    })
    await startRun(plain.deps, "ABC-1")
    assert.deepEqual(plain.checks.timeouts[0], { a: 45 * MINUTE, b: 10 * MINUTE })
  })

  it("uses 30m for a check that declares no ceiling and names none in the run", async () => {
    const h = harness()

    await startRun(h.deps, "ABC-1")

    assert.deepEqual(h.checks.timeouts[0], { test: 30 * MINUTE })
  })

  it("stores the duration of a green, and shows the stored duration when the green is reused", async () => {
    const h = harness()
    h.checks.durationMs = 12 * MINUTE + 40_000
    let coordinator = 0
    // No edit between the turns: the second check pass sees the same content and reuses the green.
    h.worker.run = async (input) => {
      if (input.role.startsWith("reviewer")) return go()
      if (input.role === "coordinator") return coordinator++ === 0 ? findings(mustFix("Missing header row")) : go()
      return done()
    }

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done", state.stopReason ?? "")
    const greens = state.greens!["."]!
    assert.equal(Object.values(greens)[0]!.durationMs, 12 * MINUTE + 40_000)
    const events = checksEvents(h)
    const second = events.at(-1)!
    assert.equal(second[0]!.reused, true)
    assert.equal(second[0]!.durationMs, 12 * MINUTE + 40_000)
  })

  it("names a timed-out check in the stop reason and the tracker comment, not an ordinary failure", async () => {
    const h = harness({ config: testConfig((config) => { config.run.max_check_fixes = 0 }) })
    h.checks.timedOut = ["test"]
    h.checks.timeoutMs = 45 * MINUTE
    h.checks.durationMs = 45 * MINUTE

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /test timed out after 45m/)
    assert.doesNotMatch(state.stopReason!, /test \(.*failed/)
    const stopped = h.tracker.comments.filter((comment) => comment.marker === "Stopped").at(-1)!
    assert.match(stopped.body, /test timed out after 45m/)
  })

  it("gives a timed-out check the check-fixer attempts before stopping", async () => {
    const h = harness({ config: testConfig((config) => { config.run.max_check_fixes = 2 }) })
    h.checks.timedOut = ["test"]
    h.checks.timeoutMs = 45 * MINUTE
    h.checks.durationMs = 45 * MINUTE

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    const fixes = h.events.filter((event) => event.type === "check-fix")
    assert.equal(fixes.length, 2)
    assert.deepEqual(fixes[0]!.failing, ["test"])
    const fixer = h.worker.callsOf("check-fixer")
    assert.equal(fixer.length, 2)
    assert.equal(fixer[0]!.brief.failingChecks![0]!.id, "test")
    assert.equal(fixer[0]!.brief.failingChecks![0]!.timedOut, true)
    assert.match(state.stopReason!, /test timed out after 45m/)
  })

  it("reports a check killed at its ceiling on the post-merge pass as a timeout, not an ordinary failure", async () => {
    const h = harness()
    h.git.mergeQueue = [{ kind: "merge-commit", sha: "mc1" }]
    const run = h.checks.run.bind(h.checks)
    let pass = 0
    h.checks.run = async (workspace, checks, timeouts) => {
      const results = await run(workspace, checks, timeouts)
      if (pass++ === 0) return results
      return results.map((result) => ({
        ...result,
        ok: false,
        timedOut: true as const,
        timeoutMs: 45 * MINUTE,
        durationMs: 45 * MINUTE,
        tail: `${result.id} timed out after 45m and was killed`,
      }))
    }

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /test timed out after 45m/)
    assert.doesNotMatch(state.stopReason!, /test \(.*failed/)
    const stopped = h.tracker.comments.filter((comment) => comment.marker === "Stopped").at(-1)!
    assert.match(stopped.body, /test timed out after 45m/)
  })
})

describe("checks — the launch flag across resume", { concurrency: true }, () => {
  async function stoppedWithFlag(config = testConfig()) {
    const a = harness({ config, sessionId: "ses_a" })
    a.deps.checkTimeoutFlag = "45m"
    a.gate.answers = [false]
    const state = await startRun(a.deps, "ABC-1")
    assert.equal(state.status, "stopped")
    assert.equal(state.check_timeout_flag, "45m")
    return a
  }

  it("freezes the flag in the checkpoint and keeps it on a resume that names none", async () => {
    const a = await stoppedWithFlag()
    const b = harness({ tracker: a.tracker, sessionId: "ses_b" })

    const state = await resumeRun(b.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.check_timeout_flag, "45m")
  })

  it("replaces the frozen flag with resume --check-timeout", async () => {
    const a = await stoppedWithFlag()
    const b = harness({ tracker: a.tracker, config: testConfig((config) => { config.run.check_timeout = "20m" }), sessionId: "ses_b" })

    const state = await resumeRun(b.deps, "ABC-1", [{ path: "run.check_timeout", value: "20m", source: "flag --check-timeout" }])

    assert.equal(state.status, "done")
    assert.equal(state.check_timeout_flag, "20m")
  })

  it("refuses resume --check-timeout above the current team limit, naming the limit and the value", async () => {
    const a = await stoppedWithFlag()
    const b = harness({
      tracker: a.tracker,
      config: testConfig((config) => {
        config.run.check_timeout = "4h"
        config.limits = { "run.check_timeout": { max: "2h" } }
      }),
      sessionId: "ses_b",
    })

    await assert.rejects(
      resumeRun(b.deps, "ABC-1", [{ path: "run.check_timeout", value: "4h", source: "flag --check-timeout" }]),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`)
        assert.match(error.message, /"4h"/)
        assert.match(error.message, /"2h"/)
        assert.match(error.message, /at most/)
        return true
      },
    )
  })

  it("refuses a frozen flag above the current team limit, naming the limit and the value", async () => {
    const a = await stoppedWithFlag()
    const b = harness({
      tracker: a.tracker,
      config: testConfig((config) => { config.limits = { "run.check_timeout": { max: "30m" } } }),
      sessionId: "ses_b",
    })

    await assert.rejects(
      resumeRun(b.deps, "ABC-1"),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`)
        assert.match(error.message, /"45m"/)
        assert.match(error.message, /"30m"/)
        assert.match(error.message, /at most/)
        return true
      },
    )
  })

  it("refuses a frozen run default above a limit tightened before the resume", async () => {
    const a = harness({ config: testConfig((config) => { config.run.check_timeout = "45m" }), sessionId: "ses_a" })
    a.gate.answers = [false]
    await startRun(a.deps, "ABC-1")
    const b = harness({
      tracker: a.tracker,
      config: testConfig((config) => { config.limits = { "run.check_timeout": { max: "30m" } } }),
      sessionId: "ses_b",
    })

    await assert.rejects(resumeRun(b.deps, "ABC-1"), (error: unknown) => {
      assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`)
      assert.match(error.message, /"45m"/)
      assert.match(error.message, /"30m"/)
      return true
    })
  })
})
