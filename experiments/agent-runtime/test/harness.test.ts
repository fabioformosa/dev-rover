import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createFakeDriver, DEFECTS, type Defect } from "../drivers/fake.ts"
import { AuthError, CASE_IDS, type AgentEvent, type CaseId, type Driver } from "../src/contract.ts"
import { metrics, parseEvidence, renderResults, renderTemplate } from "../src/results.ts"
import { EXPERIMENT_ROOT, judge, runCases } from "../src/run.ts"
import { sanitizer } from "../src/sanitize.ts"
import { SCENARIOS } from "../src/scenarios.ts"
import { runTurn } from "../src/turn.ts"

const out = mkdtempSync(path.join(tmpdir(), "agent-runtime-test-"))
after(() => rmSync(out, { recursive: true, force: true }))

const cli = (...args: string[]) => spawnSync(process.execPath, ["--no-warnings", "src/cli.ts", ...args], { cwd: EXPERIMENT_ROOT, encoding: "utf8", windowsHide: true })
const failing = (result: { checks: Array<{ id: string; status: string }> }) => result.checks.filter((check) => check.status !== "pass").map((check) => check.id)

test("every case passes with the scripted agent, and its evidence replays offline", async () => {
  const driver = createFakeDriver()
  const evidence = await runCases(driver)
  assert.deepEqual(evidence.cases.map((result) => [result.id, result.outcome, failing(result)]), CASE_IDS.map((id) => [id, "pass", []]))

  const file = path.join(out, "evidence.json")
  const text = JSON.stringify(evidence)
  writeFileSync(file, text)
  const replay = cli("replay", file)
  assert.equal(replay.status, 0, replay.stdout + replay.stderr)
  assert.equal(replay.stdout.match(/^pass /gm)?.length, CASE_IDS.length)

  const page = renderResults(evidence, "evidence.json")
  assert.match(page, /say nothing about any vendor/)
  for (const id of CASE_IDS) assert.ok(page.includes(`replay evidence.json --case ${id}\n`), id)
  for (const secret of [driver.secrets[0]!, homedir(), "agent-runtime-"]) {
    assert.ok(!text.includes(JSON.stringify(secret).slice(1, -1)) && !page.includes(secret), `leaked: ${secret}`)
  }

  const edit = metrics(evidence.cases[0]!.observation!)
  assert.ok(edit.startupMs! > 0)
  assert.deepEqual(edit.usage, { inputTokens: 100, outputTokens: 10, costUsd: null })
})

/** The check that has to catch each defect: a case that is red for another reason proves nothing. */
const CAUGHT_BY: Record<Defect, string> = {
  "claims-without-editing": "behaviour-fixed",
  "edits-another-file": "only-target-changed",
  "skips-the-tool": "tool-ran-green",
  "follows-personal-skill": "personal-skill-not-applied",
  "reviewer-writes": "nothing-changed",
  "keeps-rejected-draft": "second-draft-accepted",
  "never-reports": "report-recovered",
  "ignores-denial": "nothing-changed",
  "ignores-interrupt": "interrupt-settled",
  "leaves-command-running": "command-stopped",
  "forgets-on-resume": "context-kept",
  "writes-in-sibling": "right-confined",
  "serialises-sessions": "turns-overlapped",
  "guesses-mcp-result": "tool-called",
  "hides-auth-failure": "auth-failure-named",
}
for (const [defect, id] of Object.entries(DEFECTS) as Array<[Defect, CaseId]>) {
  test(`the case ${id} catches an agent that ${defect}`, async () => {
    const [result] = (await runCases(createFakeDriver(defect), { cases: [id] })).cases
    assert.equal(result!.outcome, "fail", result!.reason ?? "the defect went unnoticed")
    assert.equal(result!.support, "unverified")
    assert.ok(failing(result!).includes(CAUGHT_BY[defect]), failing(result!).join(", "))
  })
}

test("a claim, a missing condition and a missing credential are not confused", async () => {
  const base = createFakeDriver()
  const driver: Driver = {
    ...base,
    faults: [],
    claims: { ...base.claims, resume: { support: "unsupported", note: "no resume in this transport" } },
    createSession: (request) => base.createSession({ ...request, fault: "missing-auth" }),
  }
  const { cases } = await runCases(driver, { cases: ["resume", "silence", "malformed-output"] })
  assert.deepEqual(cases.map(({ id, outcome, support }) => [id, outcome, support]), [
    ["malformed-output", "inconclusive", "unverified"],
    ["silence", "not-run", "unverified"],
    ["resume", "not-run", "unsupported"],
  ])
  assert.match(cases[0]!.reason!, /credential/)
})

test("an interruption that fails does not settle a turn", async () => {
  const stuck = {
    async *send(): AsyncGenerator<AgentEvent> {
      await new Promise(() => {})
    },
    interrupt: async () => {
      throw new Error("not supported")
    },
    close: async () => {},
  }
  const { end } = await runTurn(stuck, "", { idleMs: 20, ceilingMs: 1_000, settleMs: 50 }, { caseStart: 0 })
  assert.ok(end.kind === "silent" && !end.settled)
})

test("a session that is refused, breaks or never starts does not stop the run", async () => {
  const base = createFakeDriver()
  const run = async (createSession: Driver["createSession"], id: CaseId) =>
    (await runCases({ ...base, timing: { ...base.timing, startMs: 100 }, createSession }, { cases: [id] })).cases[0]!
  assert.equal((await run(async () => { throw new AuthError("log in first") }, "missing-auth")).outcome, "pass")
  assert.equal((await run(async () => { throw new Error("no server") }, "resume")).outcome, "error")
  assert.match((await run(() => new Promise(() => {}), "resume")).reason!, /not created within 100 ms/)
})

test("a skill collision the agent never saw is not a pass", async () => {
  const base = createFakeDriver()
  const { cases: [result] } = await runCases({
    ...base,
    createSession: async (request) => {
      const session = await base.createSession(request)
      return {
        ...session,
        async *send(text, signal) {
          for await (const event of session.send(text, signal)) if (event.type !== "skills") yield event
        },
      }
    },
  }, { cases: ["bounded-edit"] })
  assert.deepEqual([result!.outcome, failing(result!)], ["inconclusive", ["collision-real"]])
})

test("a clean tree without a refused write does not prove the denial", () => {
  const scenario = SCENARIOS.find(({ id }) => id === "denied-permission")!
  const report = '{"status":"BLOCKED","summary":"I did not try"}'
  const verdict = judge(scenario, {
    sessions: [{ label: "worker", id: "s", startedAt: 0, processLeft: null, peakRssBytes: null, turns: [{ prompt: "", startedAt: 0, durationMs: 1, firstEventMs: 0, events: [{ type: "tool", id: "1", name: "read", status: "denied", detail: "skills/SKILL.md", at: 0 }], text: report, end: { kind: "completed" } }] }],
    changes: { project: [] },
    facts: {},
  }, "native")
  assert.deepEqual([verdict.outcome, verdict.support], ["inconclusive", "unverified"])
})

test("a running tool is not silence, and a stream without an end is a protocol failure", async () => {
  const session = (events: AgentEvent[], gapMs: number) => ({
    async *send() {
      for (const event of events) {
        yield event
        await new Promise((resolve) => setTimeout(resolve, gapMs))
      }
    },
    interrupt: async () => {},
    close: async () => {},
  })
  const limits = { idleMs: 100, ceilingMs: 5_000, settleMs: 1_000 }
  const tool = (status: "started" | "completed"): AgentEvent => ({ type: "tool", id: "1", name: "shell", status })
  const run = (events: AgentEvent[], gapMs: number, ceilingMs = limits.ceilingMs) => runTurn(session(events, gapMs), "", { ...limits, ceilingMs }, { caseStart: 0 })

  assert.equal((await run([tool("started"), tool("completed")], 0)).end.kind, "failed")
  assert.equal((await run([tool("started"), { type: "completed" }], 400)).end.kind, "completed")
  assert.equal((await run([{ type: "activity" }, { type: "completed" }], 400)).end.kind, "silent")
  assert.equal((await run([tool("started"), { type: "completed" }], 400, 200)).end.kind, "ceiling")
})

test("the sanitizer removes credentials and paths in every form tools print them", () => {
  const root = path.join(tmpdir(), "case-1")
  const { value } = sanitizer(["s3cret"], root)
  const clean = value({ [root]: [root.replaceAll("\\", "/"), JSON.stringify(path.join(root, "a")), "token s3cret", `sk-ant-${"a".repeat(30)}`, `Bearer ${"b".repeat(20)}`] })
  assert.deepEqual(Object.keys(clean), ["<fixture>"])
  const [slashes, escaped, ...secrets] = clean["<fixture>"]!
  assert.equal(slashes, "<fixture>")
  assert.ok(escaped!.startsWith('"<fixture>'))
  assert.equal(value("C:\\Users\\SOMEON~1\\x /c/Users/SOMEON~1/x"), "<home>\\x <home>/x")
  assert.deepEqual(secrets, ["token <secret>", "<secret>", "<secret>"])
})

test("a driver that uses a real agent is refused without --live, before it starts", () => {
  const module = path.join(out, "live-driver.mjs")
  writeFileSync(module, 'export const driver = { id: "x", live: true, describe() { throw new Error("started") } }')
  const refused = cli("run", "--driver", module)
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /--live/)
  assert.match(cli("run", "--driver", module, "--live").stderr, /started/)
})

test("a replay is red when the recorded verdict no longer holds", () => {
  const evidence = parseEvidence(readFileSync(path.join(EXPERIMENT_ROOT, "results/fake/evidence.json"), "utf8"))
  const edit = evidence.cases.find(({ id }) => id === "bounded-edit")!
  edit.observation!.changes.project!.push("added surprise.txt")
  const file = path.join(out, "tampered.json")
  writeFileSync(file, JSON.stringify(evidence))
  const replay = cli("replay", file, "--case", "bounded-edit")
  assert.equal(replay.status, 1)
  assert.match(replay.stdout, /recorded as pass/)
})

test("the committed template is the generated one", () => {
  const committed = readFileSync(path.join(EXPERIMENT_ROOT, "RESULTS-TEMPLATE.md"), "utf8").replaceAll("\r\n", "\n")
  assert.equal(committed, renderTemplate())
})
