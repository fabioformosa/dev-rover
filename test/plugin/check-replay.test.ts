import assert from "node:assert/strict"
import path from "node:path"
import { describe, it } from "node:test"
import { GreenLedger } from "../../src/engine/ledger.ts"
import { CheckReplay, REPLAY_TOOL } from "../../src/plugin/check-replay.ts"

const root = path.resolve("/worktrees/ABC-1/app")

function setup() {
  const trees: Record<string, string> = { [root]: "tree1" }
  const replay = new CheckReplay(async (dir) => trees[path.resolve(dir)] ?? "unknown")
  const ledger = new GreenLedger({}, () => "", () => [{ id: "test", run: "npm test" }])
  const unwatch = replay.watch("ses_dev", { ledger, workspaces: [{ repo: ".", path: root, branch: "dev-rover/ABC-1", baseSha: "base" }], directory: root })
  return { trees, replay, ledger, unwatch }
}

const call = (id: string, command: string, extra: Record<string, unknown> = {}, sessionID = "ses_dev") => ({ tool: "shell", sessionID, id, input: { command, ...extra } })
const completed = (id: string, exitCode: number, output = "ok") => ({ tool: "shell", id, status: "completed" as const, result: { output: { exitCode, output } } })

describe("check replay in worker sessions", () => {
  it("records a check a worker runs green, then answers it without running it on the same content", async () => {
    const { replay, ledger } = setup()

    const first = call("c1", "npm test")
    await replay.before(first)
    assert.equal(first.tool, "shell", "the first run goes through")
    await replay.after(completed("c1", 0, "42 passing"))
    assert.ok(ledger.green(".", "npm test", "tree1"))

    const again = call("c2", "npm run test")
    await replay.before(again)
    assert.equal(again.tool, REPLAY_TOOL)
    assert.match((again.input as unknown as { answer: string }).answer, /already passed on exactly the content[\s\S]+42 passing/)
  })

  it("runs again after an edit, and never records a red run or one that changed the files", async () => {
    const { trees, replay, ledger } = setup()

    await replay.before(call("c1", "npm test"))
    await replay.after(completed("c1", 1))
    assert.equal(ledger.green(".", "npm test", "tree1"), undefined, "a red run is not kept")

    await replay.before(call("c2", "npm test"))
    trees[root] = "tree2"
    await replay.after(completed("c2", 0))
    assert.equal(ledger.green(".", "npm test", "tree1"), undefined, "the files changed while it ran")
    assert.equal(ledger.green(".", "npm test", "tree2"), undefined)

    ledger.record(".", "npm test", "tree2")
    trees[root] = "tree3"
    const edited = call("c3", "npm test")
    await replay.before(edited)
    assert.equal(edited.tool, "shell")
  })

  it("tells the run of every check it answers instead of running it", async () => {
    const root2 = path.resolve("/worktrees/ABC-2/app")
    const replay = new CheckReplay(async () => "tree1")
    const ledger = new GreenLedger({}, () => "", () => [{ id: "test", run: "npm test" }])
    ledger.record(".", "npm test", "tree1")
    const told: string[] = []
    replay.watch("ses_dev", {
      ledger, workspaces: [{ repo: ".", path: root2, branch: "dev-rover/ABC-2", baseSha: "base" }], directory: root2,
      onReplay: (command) => told.push(command),
    })

    await replay.before(call("c1", "npm test"))
    await replay.before(call("c2", "npm run lint"))

    assert.deepEqual(told, ["npm test"])
  })

  it("touches nothing outside the checks, the repository root and the sessions it watches", async () => {
    const { replay, ledger, unwatch } = setup()
    ledger.record(".", "npm test", "tree1")

    const other = call("c1", "npm run test:all")
    const sub = call("c2", "npm test", { workdir: "packages/a" })
    const elsewhere = call("c3", "npm test", {}, "ses_main")
    for (const event of [other, sub, elsewhere]) await replay.before(event)
    assert.deepEqual([other.tool, sub.tool, elsewhere.tool], ["shell", "shell", "shell"])

    unwatch()
    const late = call("c4", "npm test")
    await replay.before(late)
    assert.equal(late.tool, "shell", "the turn is over")
  })
})
