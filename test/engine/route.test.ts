import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { DevRoverConfig } from "../../src/config/index.ts"
import { resumeRun, startRun } from "../../src/engine/engine.ts"
import type { RunEvent } from "../../src/engine/types.ts"
import { harness, testConfig, testTask } from "../support/fakes.ts"

const REPOS = ["billing-model", "billing-service", "web-portal", "reporting"]

/** A library, then the service and the portal that build against it. */
const CHAIN = "1. billing-model [release]: adds the currency to the invoice model\n2. billing-service, web-portal: show and export the currency"
/** The same change on three repositories, one at a time. */
const ROLLOUT = "1. billing-service: bump the logging library\n2. web-portal: bump the logging library\n3. reporting: bump the logging library"

function routeConfig(edit: (config: DevRoverConfig) => void = () => {}): DevRoverConfig {
  return testConfig((c) => {
    c.release = { adapter: "fake", options: {}, params: { kind: "snapshot" } }
    edit(c)
  })
}

/** The run harness of the route scenarios: the repositories discovery found. */
function routeHarness(options: Parameters<typeof harness>[0] = {}) {
  const { config, repos, ...rest } = options
  return harness({ ...rest, config: config ?? routeConfig(), repos: repos ?? REPOS })
}

/** The remote decides the target branch: a project spanning `main` and the historical `master`. */
function routedByRemote(edit: (config: DevRoverConfig) => void = () => {}): DevRoverConfig {
  return routeConfig((config) => {
    delete config.vcs.main_branch
    edit(config)
  })
}

function routed(route: string) {
  return testTask({ description: `## Summary\n\nShow the currency of every invoice.\n\n## Route\n\n${route}\n` })
}

function chain(options: Parameters<typeof harness>[0] = {}) {
  return routeHarness({ task: routed(CHAIN), ...options })
}

const repos = (workspaces: Array<{ repo: string }>) => workspaces.map((w) => w.repo)

const boardTexts = (events: RunEvent[]) => events.flatMap((event) => (event.type === "board" ? [event.text] : []))
const legLines = (text: string) => text.split("\n").filter((line) => line.startsWith("[leg "))
const legOrder = (text: string) => legLines(text).map((line) => line.match(/^\[leg (\d+)\]/)?.[1])

describe("route — a chain of legs", () => {
  it("merges and publishes the producer before the consumer leg starts", async () => {
    const h = chain()

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(h.git.created, ["billing-model", "billing-service", "web-portal"])
    const model = h.git.pushLog.find((push) => push.repo === "billing-model")!
    assert.deepEqual(h.release.published, [{ repo: "billing-model", sha: model.sha, leg: 1, params: { kind: "snapshot" } }])
    assert.ok(h.journal.indexOf("release:billing-model:published") < h.journal.lastIndexOf("workspace"))
    assert.deepEqual(h.ci.repos, ["billing-model", "billing-service", "web-portal"])
    assert.deepEqual(h.tracker.transitions, ["In Progress", "In Review", "In Progress", "In Review", "Done"])
    assert.deepEqual(h.tracker.written(), [
      "Started", "Reviews", "Review report", "Merge ready", "Merged", "Leg done",
      "Started", "Reviews", "Review report", "Merge ready", "Merged", "Closed",
    ])
    assert.deepEqual(h.git.cleaned, ["billing-model", "billing-service", "web-portal"])
  })

  it("gives every worker its leg, and the later legs what the earlier ones delivered", async () => {
    const h = chain()

    await startRun(h.deps, "ABC-1")

    const [first, second] = h.worker.callsOf("dev")
    assert.deepEqual(repos(first!.workspaces), ["billing-model"])
    assert.deepEqual(first!.brief.leg, { number: 1, of: 2, summary: "adds the currency to the invoice model", release: true })
    assert.equal(first!.brief.upstream, undefined)
    assert.deepEqual(repos(second!.workspaces), ["billing-service", "web-portal"])
    assert.deepEqual(second!.brief.repos.map((r) => r.repo), ["billing-service", "web-portal"])
    assert.deepEqual(second!.brief.upstream, [{
      leg: 1,
      repo: "billing-model",
      sha: h.git.pushLog[0]!.sha,
      artifacts: [{ name: "billing-model", version: "1.0.0-SNAPSHOT" }],
    }])
  })

  it("targets the branch each remote calls its default, main or master alike", async () => {
    const h = chain({ config: routedByRemote() })
    h.git.defaultBranches = { "billing-model": "master" }

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.git.mainBranches["billing-model"], "master")
    assert.equal(h.git.mainBranches["billing-service"], "main")
  })

  it("keeps an explicit target branch over the remote's default", async () => {
    const h = routeHarness({
      task: routed(ROLLOUT),
      repoConfig: () => routeConfig((config) => { config.vcs.main_branch = "trunk" }),
    })
    h.git.defaultBranches = { "billing-service": "master" }

    await startRun(h.deps, "ABC-1")

    assert.equal(h.git.mainBranches["billing-service"], "trunk")
  })

  it("stops before creating worktrees when no default branch can be read", async () => {
    const h = chain({ config: routedByRemote() })
    h.git.unreadableDefaultBranches = ["billing-model"]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason ?? "", /billing-model.*vcs\.main_branch/)
    assert.deepEqual(h.git.created, [])
    assert.deepEqual(h.tracker.transitions, [])
  })

  it("refuses a route naming repositories discovery did not find, touching nothing", async () => {
    const h = routeHarness({ task: routed("1. billing-model: x\n2. ledger: y") })

    const state = await startRun(h.deps, "ABC-1")

    assert.match(state.stopReason!, /not found under repos\.discovery\.roots: ledger/)
    assert.deepEqual(h.journal, [])
  })

  it("refuses a malformed route", async () => {
    const h = routeHarness({ task: routed("1. billing-model") })

    const state = await startRun(h.deps, "ABC-1")

    assert.match(state.stopReason!, /route of ABC-1 is not valid: leg 1: expected/)
    assert.deepEqual(h.journal, [])
  })

  it("stops when a repository of the route resolves to no single path, before any worktree", async () => {
    const h = routeHarness({
      task: routed("1. billing-service: x"),
      repoConfig: () => { throw new Error('repository "billing-service" is ambiguous: a/repos/billing-service, b/repos/billing-service') },
    })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /the repository "billing-service" of ABC-1 cannot be resolved: .*ambiguous/)
    assert.equal(h.git.workspaces, 0)
    assert.deepEqual(h.journal, [])
  })

  it("refuses a leg to publish when no release adapter is configured for it", async () => {
    const h = chain({ config: routeConfig((c) => { c.release.adapter = "none" }) })

    const state = await startRun(h.deps, "ABC-1")

    assert.match(state.stopReason!, /leg 1 of ABC-1 publishes billing-model, but no release adapter is configured/)
    assert.equal(h.git.workspaces, 0)
  })

  it("asks the release logic up front, and does not start when it refuses", async () => {
    const h = chain()
    h.release.refuse["billing-model"] = "the main pipeline publishes no snapshot"

    const state = await startRun(h.deps, "ABC-1")

    assert.match(state.stopReason!, /billing-model: the main pipeline publishes no snapshot/)
    assert.deepEqual(h.release.checked, [{ repo: "billing-model", params: { kind: "snapshot" } }])
    assert.equal(h.git.workspaces, 0)
  })
})

describe("route — human gates at the legs", () => {
  it("halts for the human at every leg by default", async () => {
    const h = chain()

    await startRun(h.deps, "ABC-1")

    assert.deepEqual(h.gate.calls, ["merge", "merge"])
    assert.match(h.gate.summaries[1]!, /^ABC-1, leg 2 of 2: merge/)
  })

  it("halts at every leg even when human_review_point is never: the halt was asked for", async () => {
    const h = chain({ config: routeConfig((c) => { c.run.human_review_point = "never" }) })

    await startRun(h.deps, "ABC-1")

    assert.deepEqual(h.gate.calls, ["merge", "merge"])
  })

  it("asks once with nonstop, at the first leg, saying the yes covers the route", async () => {
    const h = chain({ config: routeConfig((c) => { c.run.legs = "nonstop" }) })

    await startRun(h.deps, "ABC-1")

    assert.deepEqual(h.gate.calls, ["merge"])
    assert.match(h.gate.summaries[0]!, /covers the merge of the next legs/)
  })

  it("runs the whole route without a gate with nonstop and human_review_point never", async () => {
    const h = chain({ config: routeConfig((c) => { c.run.legs = "nonstop"; c.run.human_review_point = "never" }) })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(h.gate.calls, [])
  })

  it("shows the release preview at the producer's gate only", async () => {
    const h = chain({ releasePreview: true })

    await startRun(h.deps, "ABC-1")

    assert.deepEqual(h.release.previews, ["billing-model"])
    assert.match(h.gate.summaries[0]!, /Release of billing-model after the merge:\nbilling-model 1\.4\.0/)
    assert.doesNotMatch(h.gate.summaries[1]!, /Release of/)
  })
})

describe("route — releases", () => {
  it("stops when a release fails, without retrying it or starting the next leg", async () => {
    const h = chain()
    h.release.queue = [{ status: "failed", summary: "tag build red", artifacts: [], url: "https://ci.test/tag" }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /release of billing-model failed: tag build red \(https:\/\/ci\.test\/tag\)\. It is not retried/)
    assert.equal(h.release.published.length, 1)
    assert.deepEqual(h.git.created, ["billing-model"])
  })

  it("calls the release again on resume, without merging the leg again", async () => {
    const h = chain()
    h.release.queue = [{ status: "failed", summary: "registry down", artifacts: [] }]
    await startRun(h.deps, "ABC-1")

    const state = await resumeRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(h.release.published.length, 2)
    assert.deepEqual(h.git.pushLog.map((push) => push.repo), ["billing-model", "billing-service", "web-portal"])
  })

  it("hands the release parameters over untouched, frozen at the start", async () => {
    const perRepo = (repo: string) => routeConfig((c) => { if (repo === "billing-model") c.release.params = { kind: "release", bump: "minor" } })
    const a = chain({ repoConfig: perRepo, sessionId: "ses_a" })
    a.gate.answers = [false]
    await startRun(a.deps, "ABC-1")
    const b = chain({ tracker: a.tracker, sessionId: "ses_b" })

    await resumeRun(b.deps, "ABC-1")

    assert.deepEqual(b.release.published.map((p) => p.params), [{ kind: "release", bump: "minor" }])
  })

  it("relays the notes of the release logic when the run closes", async () => {
    const h = chain()
    h.release.queue = [{
      status: "published", summary: "snapshot published", notes: "billing-service depends on a snapshot: release billing-model later",
      artifacts: [{ name: "billing-model", version: "2.1.0-SNAPSHOT" }],
    }]

    await startRun(h.deps, "ABC-1")

    const closed = h.tracker.comments.at(-1)!
    assert.equal(closed.marker, "Closed")
    assert.match(closed.body, /From the releases:\n- billing-model: billing-service depends on a snapshot/)
    assert.match(closed.body, /published billing-model 2\.1\.0-SNAPSHOT/)
  })
})

describe("route — a rollout", () => {
  it("applies the change one repository at a time, publishing nothing", async () => {
    const h = routeHarness({ task: routed(ROLLOUT) })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(h.release.published, [])
    assert.deepEqual(h.gate.calls, ["merge", "merge", "merge"])
    const last = h.worker.callsOf("dev").at(-1)!
    assert.deepEqual(last.brief.upstream!.map((u) => [u.repo, u.artifacts.length]), [["billing-service", 0], ["web-portal", 0]])
  })
})

describe("route — the board", () => {
  it("shows the route at every leg and gate, and again when the run stops", async () => {
    const h = chain()
    h.gate.answers = [true, false]

    await startRun(h.deps, "ABC-1")

    const boards = boardTexts(h.events)
    assert.equal(boards.length, 5)
    assert.deepEqual(legLines(boards[0]!), [
      "[leg 1] billing-model [release] · development, turn 1",
      "[leg 2] billing-service, web-portal · waiting · after [leg 1]",
    ])
    const last = boards.at(-1)!
    assert.match(last, /^Route of ABC-1: 1 of 2 legs done · legs: halt$/m)
    assert.deepEqual(legOrder(last), ["1", "2"])
    const diagram = legLines(last)
    assert.equal(diagram.length, 2)
    assert.match(diagram[0]!, /^\[leg 1\] billing-model \[release\] · done: billing-model merged\d+, published billing-model 1\.0\.0-SNAPSHOT$/)
    assert.match(diagram[1]!, /^\[leg 2\] billing-service, web-portal · stopped at merge · after \[leg 1\]$/)
    for (const text of boards) {
      assert.deepEqual(legOrder(text), ["1", "2"], "leg lines follow route order")
      assert.doesNotMatch(text, /\|/)
    }
    assert.doesNotMatch(last, /adds the currency to the invoice model|show and export the currency/)
    const stopped = h.tracker.comments.at(-1)!
    assert.equal(stopped.marker, "Stopped")
    assert.ok(stopped.body.includes("**Route of ABC-1**: 1 of 2 legs done · legs: halt"))
    assert.match(stopped.body, /\| Leg \| Repositories \| Delivers \| Status \|/)
    assert.match(stopped.body, /\| 1 \| billing-model \[release\] \| adds the currency to the invoice model \| done: billing-model merged\d+, published billing-model 1\.0\.0-SNAPSHOT \|/)
    assert.match(stopped.body, /\| 2 \| billing-service, web-portal \| show and export the currency \| \*\*stopped\*\* at merge \|/)
  })

  it("shows the route again on resume", async () => {
    const h = chain()
    h.gate.answers = [false]
    await startRun(h.deps, "ABC-1")
    h.events.length = 0

    await resumeRun(h.deps, "ABC-1")

    assert.deepEqual(h.events.slice(0, 2).map((e) => e.type), ["resumed", "board"])
    const resumed = boardTexts(h.events)[0]!
    assert.deepEqual(legLines(resumed), [
      "[leg 1] billing-model [release] · merge",
      "[leg 2] billing-service, web-portal · waiting · after [leg 1]",
    ])
    assert.doesNotMatch(resumed, /\||\*\*/)
  })

  it("shows the finished diagram again when the run closes", async () => {
    const h = chain({ config: routeConfig((c) => { c.run.legs = "nonstop"; c.run.human_review_point = "never" }) })

    await startRun(h.deps, "ABC-1")

    const boards = boardTexts(h.events)
    assert.equal(boards.length, 3)
    const last = boards.at(-1)!
    assert.match(last, /^Route of ABC-1: 2 of 2 legs done · legs: nonstop$/m)
    const diagram = legLines(last)
    assert.equal(diagram.length, 2)
    assert.match(diagram[0]!, /^\[leg 1\] billing-model \[release\] · done: billing-model merged\d+, published billing-model 1\.0\.0-SNAPSHOT$/)
    assert.match(diagram[1]!, /^\[leg 2\] billing-service, web-portal · done: billing-service merged\d+; web-portal merged\d+ · after \[leg 1\]$/)
  })

  it("shows every earlier leg a leg waits on after its status, in declared order", async () => {
    const h = routeHarness({
      task: routed("1. billing-model [release]: adds the currency\n2. billing-service: shows it\n3. reporting (after 1, 2): exports it"),
    })
    h.gate.answers = [false]

    await startRun(h.deps, "ABC-1")

    const last = boardTexts(h.events).at(-1)!
    assert.deepEqual(legLines(last), [
      "[leg 1] billing-model [release] · stopped at merge",
      "[leg 2] billing-service · waiting · after [leg 1]",
      "[leg 3] reporting · waiting for leg 1, 2 · after [leg 1], [leg 2]",
    ])
    assert.deepEqual(legOrder(last), ["1", "2", "3"])

    const reversed = routeHarness({
      task: routed("1. billing-model [release]: adds the currency\n2. billing-service: shows it\n3. reporting (after 2, 1): exports it"),
    })
    reversed.gate.answers = [false]
    await startRun(reversed.deps, "ABC-1")
    const reverseLast = boardTexts(reversed.events).at(-1)!
    assert.deepEqual(legLines(reverseLast), [
      "[leg 1] billing-model [release] · stopped at merge",
      "[leg 2] billing-service · waiting · after [leg 1]",
      "[leg 3] reporting · waiting for leg 2, 1 · after [leg 2], [leg 1]",
    ])
    assert.deepEqual(legOrder(reverseLast), ["1", "2", "3"])
  })

  it("resumes the second leg on another machine without redoing the first", async () => {
    const a = chain({ sessionId: "ses_a" })
    a.gate.answers = [true, false]
    await startRun(a.deps, "ABC-1")
    const b = chain({ tracker: a.tracker, sessionId: "ses_b" })

    const state = await resumeRun(b.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(b.worker.calls.length, 0)
    assert.deepEqual(b.release.published, [])
    assert.deepEqual(b.git.restored.map((w) => w.repo), ["billing-service", "web-portal"])
    assert.deepEqual(b.git.pushLog.map((push) => push.repo), ["billing-service", "web-portal"])
    assert.deepEqual(b.gate.calls, ["merge"])
  })

  it("shows no board for a work item without a route", async () => {
    const h = harness()

    await startRun(h.deps, "ABC-1")

    assert.equal(h.events.filter((e) => e.type === "board").length, 0)
  })
})

describe("route — a leg with several repositories", () => {
  const together = "1. billing-service, web-portal: show the currency"

  it("merges a backend and its frontend together, behind one gate", async () => {
    const h = routeHarness({ task: routed(together) })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(h.gate.calls, ["merge"])
    assert.deepEqual(h.git.pushLog.map((push) => push.repo), ["billing-service", "web-portal"])
    assert.deepEqual(h.ci.repos, ["billing-service", "web-portal"])
    assert.equal(h.events.filter((e) => e.type === "board").length, 0)
  })

  it("fixes only the repository whose CI went red", async () => {
    const h = routeHarness({ task: routed(together) })
    h.ci.queue = [{ result: "success" }, { result: "failure", url: "https://ci.test/portal" }, { result: "success" }]

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.equal(state.fixTurns, 1)
    assert.deepEqual(repos(h.worker.callsOf("ci-fixer")[0]!.workspaces), ["web-portal"])
    assert.match(h.worker.callsOf("ci-fixer")[0]!.brief.changeRequest[0]!.title, /CI is red on main in web-portal/)
    assert.deepEqual(h.git.pushLog.map((push) => push.repo), ["billing-service", "web-portal", "web-portal"])
  })
})

describe("route — repositories of a leg in parallel", () => {
  const together = "1. billing-service, web-portal: show the currency"
  const parallel = (repos: number) => routeHarness({ config: routeConfig((c) => { c.run.parallel.repos = repos }), task: routed(together) })

  it("gives each repository its own dev session, at the same time, then one review of the whole leg", async () => {
    const h = parallel(2)
    let inFlight = 0
    let most = 0
    const dev = async () => {
      most = Math.max(most, ++inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight--
      return { status: "DONE", summary: "done" }
    }
    h.worker.script("dev", dev, dev)

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    const devs = h.worker.callsOf("dev")
    assert.deepEqual(devs.map((call) => repos(call.workspaces)), [["billing-service"], ["web-portal"]])
    assert.deepEqual(devs.map((call) => call.brief.repos.map((r) => r.repo)), [["billing-service"], ["web-portal"]])
    assert.deepEqual(devs[0]!.brief.parallel, { repos: ["web-portal"] })
    assert.equal(most, 2)
    assert.deepEqual(repos(h.worker.callsOf("coordinator")[0]!.workspaces), ["billing-service", "web-portal"])
  })

  it("reworks only the repositories the findings name; a finding that names none goes to all", async () => {
    const h = parallel(2)
    h.worker.script("coordinator",
      { status: "DONE", summary: "x", verdict: "NO-GO", findings: [{ severity: "MUST-FIX", title: "wrong rounding", location: "web-portal: src/total.ts:4" }] },
      { status: "DONE", summary: "x", verdict: "NO-GO", findings: [{ severity: "MUST-FIX", title: "currency missing from the contract", location: "docs" }] },
      { status: "DONE", summary: "ok", verdict: "GO", findings: [] })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    const devs = h.worker.callsOf("dev").map((call) => [call.brief.turn, repos(call.workspaces)[0], call.brief.changeRequest.length])
    assert.deepEqual(devs, [[1, "billing-service", 0], [1, "web-portal", 0], [2, "web-portal", 1], [3, "billing-service", 1], [3, "web-portal", 1]])
  })

  it("stops on the first blocked repository, and keeps one session for all with parallel 1", async () => {
    const h = parallel(2)
    h.worker.script("dev", { status: "DONE", summary: "ok" }, { status: "BLOCKED", summary: "no", blocker: "the contract does not say the field name" })

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /dev in web-portal is blocked: the contract does not say the field name/)
    const one = routeHarness({ task: routed(together) })
    await startRun(one.deps, "ABC-1")
    assert.deepEqual(one.worker.callsOf("dev").map((call) => repos(call.workspaces)), [["billing-service", "web-portal"]])
  })
})

describe("route — legs in parallel", () => {
  /** A library, then two consumers that only need the library. */
  const FAN = "1. billing-model [release]: adds the currency\n2. billing-service (after 1): shows it\n3. web-portal (after 1): exports it"
  const fan = (legs = 2) => routeHarness({ config: routeConfig((c) => { c.run.parallel.legs = legs }), task: routed(FAN) })

  /** Dev sessions that take a while, to see which legs overlap. */
  function timed(h: ReturnType<typeof fan>) {
    let inFlight = 0
    const overlapping: string[] = []
    h.worker.run = async (input) => {
      h.worker.calls.push(structuredClone({ ...input, ledger: undefined }))
      if (input.role !== "dev") return input.role === "coordinator" || input.role.startsWith("reviewer") ? { status: "DONE", summary: "ok", verdict: "GO", findings: [] } : { status: "DONE", summary: "ok" }
      if (++inFlight > 1) overlapping.push(input.workspaces.map((w) => w.repo).join(","))
      await new Promise((resolve) => setTimeout(resolve, 10))
      inFlight--
      return { status: "DONE", summary: "done" }
    }
    return overlapping
  }

  it("develops the legs that wait only for the library together, each with its own gate", async () => {
    const h = fan()
    const overlapping = timed(h)

    const state = await startRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(overlapping, ["web-portal"], "the portal starts while the service is developed")
    assert.deepEqual(h.gate.calls, ["merge", "merge", "merge"])
    assert.deepEqual(h.release.published.map((p) => p.repo), ["billing-model"])
    const service = h.worker.callsOf("dev").find((call) => call.brief.leg?.number === 2)!
    assert.deepEqual(service.brief.upstream!.map((u) => [u.repo, u.artifacts[0]?.version]), [["billing-model", "1.0.0-SNAPSHOT"]])
    assert.equal(h.tracker.written().filter((m) => m === "Leg done").length, 3)
    assert.equal(h.tracker.written().at(-1), "Closed")
    assert.equal(h.tracker.written().filter((m) => m === "Closed").length, 1)
    const boards = boardTexts(h.events)
    for (const index of [1, 2]) {
      const starting = boards.find((text) => legLines(text)[index]?.includes(" · starting"))
      assert.ok(starting, `leg ${index + 1} posts the board when it starts in parallel`)
    }
    for (const text of boards) {
      assert.deepEqual(legOrder(text), ["1", "2", "3"], "leg lines follow route order")
      assert.doesNotMatch(text, /\|/)
    }
  })

  it("keeps the chain when the route says nothing, and goes one at a time with parallel 1", async () => {
    for (const h of [routeHarness({ config: routeConfig((c) => { c.run.parallel.legs = 2 }), task: routed(CHAIN) }), fan(1)]) {
      const overlapping = timed(h)
      const state = await startRun(h.deps, "ABC-1")
      assert.equal(state.status, "done")
      assert.deepEqual(overlapping, [])
    }
  })

  it("stops the run when one leg stops, and the others end their loop; resume goes on with both", async () => {
    const h = fan()
    timed(h)
    h.gate.answers = [true, true, false]

    const stopped = await startRun(h.deps, "ABC-1")

    assert.equal(stopped.status, "stopped")
    assert.match(stopped.stopReason!, /merge not approved/)
    assert.equal(h.tracker.written().filter((m) => m === "Stopped").length, 1)
    assert.ok(!h.tracker.written().includes("Closed"))

    const resumed = await resumeRun(h.deps, "ABC-1")

    assert.equal(resumed.status, "done")
    assert.ok(resumed.legs.every((leg) => leg.status === "done"))
    assert.deepEqual(h.release.published.map((p) => p.repo), ["billing-model"], "the library is not published again")
  })
})

describe("route — plan amendments", () => {
  async function amend(h: ReturnType<typeof chain>, route: string) {
    await h.tracker.update("ABC-1", { title: "Export invoices as CSV", description: routed(route).description })
    await h.tracker.comment("ABC-1", "Plan amendment", "**[dev-rover] Plan amendment**\n\nThe portal is out of scope.")
  }

  it("follows the amended route for the legs not started yet", async () => {
    const h = chain()
    h.worker.script("dev", { status: "BLOCKED", summary: "unclear", blocker: "Does the portal change too?" })
    await startRun(h.deps, "ABC-1")
    await amend(h, "1. billing-model [release]: adds the currency to the invoice model\n2. billing-service: show the currency")

    const state = await resumeRun(h.deps, "ABC-1")

    assert.equal(state.status, "done")
    assert.deepEqual(h.git.created, ["billing-model", "billing-service"])
    assert.equal(h.worker.callsOf("dev")[1]!.brief.changeRequest[0]!.source, "plan-amendment")
  })

  it("stops when the amendment changes a leg already done", async () => {
    const h = chain()
    h.gate.answers = [true, false]
    await startRun(h.deps, "ABC-1")
    await amend(h, "1. billing-model, reporting [release]: adds the currency\n2. billing-service, web-portal: show and export the currency")

    const state = await resumeRun(h.deps, "ABC-1")

    assert.equal(state.status, "stopped")
    assert.match(state.stopReason!, /changes the repositories of leg 1, which is done or under way/)
  })
})
