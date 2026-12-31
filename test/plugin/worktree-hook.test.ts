import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { WORKTREE_HOOK_FAILURE_TOOL, WorktreeHooks, sharedWorktreeHooks, type ShellCallBefore } from "../../src/adapters/worktree-hook.ts"
import { DevRover } from "../../src/plugin/runtime.ts"
import { commitFile, git } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"
import {
  REPORT,
  type SessionInfo,
  commandReport,
  fx,
  host,
  launch,
  mainSession,
  messages,
  planned,
  requestsOf,
  state,
  until,
} from "../support/plugin-host.ts"

const HOOK_RUNS = path.join(fx.project, ".dev-rover", "hook-runs.jsonl")

function hookRecords(file = HOOK_RUNS): Array<Record<string, unknown>> {
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
}

function toolResults(requester: string): string[] {
  return (requestsOf(requester).at(-1)?.body.messages ?? [])
    .filter((message) => message.role === "tool")
    .map((message) => String(message.content))
}

/** A finished run pushes the merged main through the worktree: bring the fixture checkout to it. */
function syncMainToOrigin(): void {
  git(fx.project, "fetch", "--quiet", "origin")
  git(fx.project, "checkout", "--quiet", "-B", "main", "origin/main")
}

function failureLogPath(message: string): string {
  const match = /full log: ([^\r\n]+)/.exec(message)
  assert.ok(match, message)
  return match[1]!.trim()
}

describe("plugin in OpenCode — worktree hook", { timeout: 1_500_000 }, () => {
  it("blocks a failing shell call with tail and log path, retries after the fix, and skips unchanged files", async () => {
    commitFile(fx.project, ".dev-rover/worktree-setup.cjs", `
const fs = require("node:fs");
const path = require("node:path");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const context = JSON.parse(input);
  fs.appendFileSync(path.join(context.mainWorktree, ".dev-rover", "hook-runs.jsonl"), JSON.stringify({ ...context, cwd: process.cwd() }) + "\\n");
  if (context.event === "prepare") {
    const greeting = path.join(process.cwd(), "greeting.txt");
    if (!fs.existsSync(greeting)) {
      process.stdout.write("prepare-stdout-marker\\n");
      process.stderr.write("prepare-stderr-marker\\n");
      process.exit(7);
    }
  }
});
`)
    commitFile(fx.project, ".dev-rover/repo.jsonc", JSON.stringify({
      // The check changes the watched file after the last dev preparation, so a reviewer shell
      // would retrigger prepare if reviewer sessions were registered too.
      checks: [{ id: "node", run: 'node -e "require(\'node:fs\').writeFileSync(\'greeting.txt\',\'after-check\')"' }],
      vcs: { main_branch: "main" },
      worktree: { run: "node .dev-rover/worktree-setup.cjs", watch: ["greeting.txt"], timeout: "30s" },
    }))
    git(fx.project, "push", "--quiet", "origin", "HEAD:main")
    const id = await planned("Exercise the worktree hook")
    const sessionID = await mainSession(fx.project, "main")
    let dev: string | undefined
    let reviewer: string | undefined
    state.script = async (request) => {
      const requester = String(request.headers["x-session-id"])
      if (requester === sessionID) return commandReport(request) ?? { text: "Worker update received." }
      const session: SessionInfo = await host.session.get({ sessionID: requester })
      if (session.title?.includes(" · dev turn #")) {
        dev = requester
        const results = (request.body.messages ?? []).filter((message) => message.role === "tool").length
        if (results === 0) return { tool: { name: "shell", input: { command: "echo SHOULD-NOT-RUN" } } }
        if (results === 1) return { tool: { name: "fixture_edit", input: {} } }
        if (results === 2) return { tool: { name: "shell", input: { command: "echo SHELL-RAN" } } }
        if (results === 3) return { tool: { name: "shell", input: { command: "echo SECOND-SHELL" } } }
        return { text: REPORT }
      }
      if (session.title?.includes(" · reviewer.code turn #")) {
        reviewer = requester
        const results = (request.body.messages ?? []).filter((message) => message.role === "tool").length
        if (results === 0) return { tool: { name: "shell", input: { command: "git status" } } }
        return { text: REPORT }
      }
      return { text: REPORT }
    }

    await launch(sessionID, `run ${id} --reviewers=code`)
    await until("the done message", async () => (await messages(sessionID)).some((text) => text.includes(`${id} is done`)))
    assert.ok(dev, "the dev worker ran")

    const results = toolResults(dev)
    assert.match(results[0]!, /prepare-stdout-marker/)
    assert.match(results[0]!, /prepare-stderr-marker/)
    assert.match(results[0]!, /exit code 7/)
    assert.match(results[0]!, /full log: /)
    assert.doesNotMatch(results[0]!, /SHOULD-NOT-RUN/, "the shell call did not execute while prepare failed")
    assert.match(results[2]!, /SHELL-RAN/)
    assert.match(results[3]!, /SECOND-SHELL/)
    assert.ok(reviewer, "the reviewer session ran")
    assert.ok(toolResults(reviewer).length >= 1, "the reviewer's read-only shell ran")

    const records = hookRecords()
    const devSession = await host.session.get({ sessionID: dev })
    const prepares = records.filter((record) => record.event === "prepare")
    assert.equal(prepares.length, 3, JSON.stringify(records))
    for (const prepare of prepares) {
      assert.equal(prepare.repo, ".")
      assert.equal(path.resolve(String(prepare.worktree)).toLowerCase(), path.resolve(devSession.location.directory).toLowerCase())
      assert.equal(path.resolve(String(prepare.mainWorktree)).toLowerCase(), path.resolve(fx.project).toLowerCase())
      assert.equal(path.resolve(String(prepare.cwd)).toLowerCase(), path.resolve(devSession.location.directory).toLowerCase())
    }
    assert.equal(records.filter((record) => record.event === "cleanup").length, 1)
  })

  it("guards a shell call through another plugin instance's registry", async () => {
    const root = tempDir("dev-rover-plugin-hook-")
    const worktree = path.join(root, "worktree")
    const mainWorktree = path.join(root, "main")
    mkdirSync(worktree, { recursive: true })
    mkdirSync(mainWorktree, { recursive: true })
    const script = path.join(root, "fail.cjs")
    writeFileSync(script, `
process.stdin.resume();
process.stdin.on("end", () => {
  process.stderr.write("cross-instance-hook-failure\\n");
  process.exit(6);
});
`)
    const first = new DevRover({} as never)
    const second = new DevRover({} as never)
    assert.equal(first.hooks, second.hooks)
    assert.equal(first.hooks, sharedWorktreeHooks)
    assert.ok(sharedWorktreeHooks instanceof WorktreeHooks)
    const unwatch = first.hooks.watch("ses_cross_instance", {
      directory: worktree,
      worktrees: [{
        config: { run: `node ${JSON.stringify(script)}`, timeout: "10s" },
        context: { worktree, mainWorktree, repo: ".", baseSha: "base", branch: "dev-rover/1", mainBranch: "main" },
      }],
    })
    try {
      const event: ShellCallBefore = { tool: "shell", sessionID: "ses_cross_instance", id: "call_1", input: { command: "echo never" } }
      await second.hooks.beforeShell(event)
      assert.equal(event.tool, WORKTREE_HOOK_FAILURE_TOOL)
      const message = (event.input as { message: string }).message
      assert.match(message, /cross-instance-hook-failure/)
      assert.match(message, /exit code 6/)
      assert.match(message, /full log: /)
    } finally {
      unwatch()
    }
  })

})
