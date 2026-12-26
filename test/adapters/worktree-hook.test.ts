import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { describe, it } from "node:test"
import {
  DEFAULT_WORKTREE_HOOK_TIMEOUT_MS,
  formatWorktreeHookFailure,
  globToRegExp,
  matchesGlob,
  runWorktreeHook,
  watchedFingerprint,
  WorktreeHooks,
} from "../../src/adapters/worktree-hook.ts"
import type { WorktreeHookContext } from "../../src/engine/types.ts"
import { tempDir } from "../support/temp.ts"

function script(dir: string, name: string, source: string): string {
  const file = path.join(dir, name)
  writeFileSync(file, source)
  return file
}

function context(worktree: string, mainWorktree: string): WorktreeHookContext {
  return {
    worktree,
    mainWorktree,
    repo: "billing-service",
    baseSha: "abc123",
    branch: "dev-rover/83-example",
    mainBranch: "main",
  }
}

/** A hook script that records the context and stdin, without knowing any stack or manifest. */
function recorder(dir: string, recordPath: string): string {
  return script(dir, "record.cjs", `
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const context = JSON.parse(input);
  let previous = [];
  try { previous = JSON.parse(fs.readFileSync(${JSON.stringify(recordPath)}, "utf8")); } catch {}
  previous.push({ cwd: process.cwd(), stdin: context });
  fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify(previous));
});
`)
}

describe("worktree hook runner", () => {
  it("runs the command in the worktree with the documented JSON context on stdin", async () => {
    const root = tempDir("dev-rover-hook-runner-")
    const worktree = path.join(root, "worktree")
    const mainWorktree = path.join(root, "main")
    const logDir = path.join(root, "logs")
    mkdirSync(worktree, { recursive: true })
    mkdirSync(mainWorktree, { recursive: true })
    const recordPath = path.join(root, "record.json")
    const hook = recorder(root, recordPath)

    const result = await runWorktreeHook("prepare", context(worktree, mainWorktree), { run: `node ${JSON.stringify(hook)}` }, { logDir })

    assert.equal(result.ok, true)
    const recorded = JSON.parse(readFileSync(recordPath, "utf8")) as Array<{ cwd: string; stdin: Record<string, unknown> }>
    assert.equal(recorded.length, 1)
    assert.equal(recorded[0]!.cwd.toLowerCase(), worktree.toLowerCase())
    assert.deepEqual(recorded[0]!.stdin, {
      event: "prepare",
      worktree,
      mainWorktree,
      repo: "billing-service",
      baseSha: "abc123",
      branch: "dev-rover/83-example",
      mainBranch: "main",
    })
  })

  it("writes full output to the check-log directory and exposes tail and log path on failure", async () => {
    const root = tempDir("dev-rover-hook-log-")
    const worktree = path.join(root, "worktree")
    const logDir = path.join(root, "logs")
    mkdirSync(worktree)
    const hook = script(root, "fail.cjs", `
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write("first line\\nmarker-output-42\\n");
  process.stderr.write("last diagnostic line\\n");
  process.exit(7);
});
`)

    const result = await runWorktreeHook("prepare", context(worktree, path.join(root, "main")), { run: `node ${JSON.stringify(hook)}` }, { logDir })

    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.exitCode, 7)
    assert.match(result.tail, /marker-output-42/)
    assert.match(result.tail, /last diagnostic line/)
    assert.ok(result.logPath.startsWith(logDir), result.logPath)
    const log = readFileSync(result.logPath, "utf8")
    assert.match(log, /first line/)
    assert.match(log, /marker-output-42/)
    assert.match(log, /last diagnostic line/)
    const text = formatWorktreeHookFailure("prepare", result)
    assert.match(text, /exit code 7/)
    assert.match(text, /full log: /)
    assert.ok(text.includes(result.logPath))
  })

  it("defaults the hook timeout to 30m", () => {
    assert.equal(DEFAULT_WORKTREE_HOOK_TIMEOUT_MS, 30 * 60_000)
  })

  it("applies the default 30m ceiling to a failing hook that declares no timeout", async () => {
    const root = tempDir("dev-rover-hook-default-timeout-")
    const worktree = path.join(root, "worktree")
    const logDir = path.join(root, "logs")
    mkdirSync(worktree)
    const hook = script(root, "fail-default.cjs", `
process.stdin.resume();
process.stdin.on("end", () => {
  process.stderr.write("default-timeout-failure-marker\\n");
  process.exit(5);
});
`)

    const result = await runWorktreeHook("prepare", context(worktree, path.join(root, "main")), { run: `node ${JSON.stringify(hook)}` }, { logDir })

    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.exitCode, 5)
    assert.match(readFileSync(result.logPath, "utf8"), /ceiling 30m/)
  })

  it("kills the hook process tree at the configured timeout and reports it as a failure", async () => {
    const root = tempDir("dev-rover-hook-timeout-")
    const worktree = path.join(root, "worktree")
    const logDir = path.join(root, "logs")
    const childMarker = path.join(root, "child-survived.txt")
    const childTrigger = path.join(root, "child-trigger.txt")
    mkdirSync(worktree)
    const child = script(root, "child.cjs", `
const fs = require("node:fs");
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(childTrigger)})) return;
  clearInterval(timer);
  fs.writeFileSync(${JSON.stringify(childMarker)}, "alive");
  process.exit(0);
}, 50);
`)
    const hook = script(root, "hang.cjs", `
const { spawn } = require("node:child_process");
spawn(process.execPath, [${JSON.stringify(child)}], { stdio: "ignore" });
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write("hook started\\n");
  setTimeout(() => {}, 20000);
});
`)

    const started = Date.now()
    const result = await runWorktreeHook("prepare", context(worktree, path.join(root, "main")), {
      run: `node ${JSON.stringify(hook)}`,
      timeout: "1s",
    }, { logDir })
    const elapsed = Date.now() - started

    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(result.timedOut, true)
    assert.equal(result.exitCode, 124)
    assert.equal(result.timeoutMs, 1000)
    // Killing the tree on Windows goes through taskkill, which can take seconds under the contract shard's load.
    assert.ok(elapsed < 20_000, `elapsed ${elapsed}`)
    assert.match(formatWorktreeHookFailure("prepare", result), /timed out after 1s/)
    assert.ok(existsSync(result.logPath))
    writeFileSync(childTrigger, "check")
    await sleep(2000)
    assert.equal(existsSync(childMarker), false, "the child process of the hook was killed too")
  })
})

describe("watched files fingerprint and globs", () => {
  it("matches * within a segment, ** across segments and ? for one character", () => {
    assert.equal(globToRegExp("src/*.ts").test("src/a.ts"), true)
    assert.equal(globToRegExp("src/*.ts").test("src/nested/a.ts"), false)
    assert.equal(globToRegExp("src/**/*.ts").test("src/a.ts"), true)
    assert.equal(globToRegExp("src/**/*.ts").test("src/nested/deep/a.ts"), true)
    assert.equal(globToRegExp("src/**/*.ts").test("other/a.ts"), false)
    assert.equal(matchesGlob("config/a1.json", "config/a?.json"), true)
    assert.equal(matchesGlob("config/a12.json", "config/a?.json"), false)
  })

  it("changes on content modification and addition, and ignores unwatched files", () => {
    const directory = tempDir("dev-rover-hook-fingerprint-")
    mkdirSync(path.join(directory, "config"))
    writeFileSync(path.join(directory, "config", "a.json"), "one")
    const watch = ["config/*.json", "**/manifest.txt"]

    const initial = watchedFingerprint(directory, watch)
    writeFileSync(path.join(directory, "config", "a.json"), "two")
    const modified = watchedFingerprint(directory, watch)
    assert.notEqual(modified, initial)

    writeFileSync(path.join(directory, "config", "b.json"), "new")
    const added = watchedFingerprint(directory, watch)
    assert.notEqual(added, modified)

    mkdirSync(path.join(directory, "nested", "deep"), { recursive: true })
    writeFileSync(path.join(directory, "nested", "deep", "manifest.txt"), "x")
    const nested = watchedFingerprint(directory, watch)
    assert.notEqual(nested, added)

    writeFileSync(path.join(directory, "package.json"), "watched by nothing")
    assert.equal(watchedFingerprint(directory, watch), nested)
    assert.equal(watchedFingerprint(directory, []), watchedFingerprint(directory, ["**/absent.txt"]))
  })

  it("reacts to deletion of a watched file", () => {
    const directory = tempDir("dev-rover-hook-delete-")
    writeFileSync(path.join(directory, "package.json"), "{}")
    const before = watchedFingerprint(directory, ["package.json"])
    writeFileSync(path.join(directory, "package.json"), "{ }")
    const modified = watchedFingerprint(directory, ["package.json"])
    assert.notEqual(modified, before)
    rmSync(path.join(directory, "package.json"))
    const deleted = watchedFingerprint(directory, ["package.json"])
    assert.notEqual(deleted, before)
    assert.notEqual(deleted, modified)
  })
})

describe("WorktreeHooks preparation state", () => {
  it("prepares once, skips unchanged watched files and reruns after a change or a failure", async () => {
    const root = tempDir("dev-rover-hook-state-")
    const worktree = path.join(root, "worktree")
    const logDir = path.join(root, "logs")
    mkdirSync(worktree)
    writeFileSync(path.join(worktree, "watched.txt"), "ok")
    const counter = path.join(root, "runs.txt")
    const hook = script(root, "count.cjs", `
const fs = require("node:fs");
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const context = JSON.parse(input);
  fs.appendFileSync(${JSON.stringify(counter)}, context.event + "\\n");
  if (context.event === "prepare" && fs.readFileSync(${JSON.stringify(path.join(worktree, "watched.txt"))}, "utf8").includes("fail")) {
    process.stderr.write("marker-failure\\n");
    process.exit(3);
  }
});
`)
    const hooks = new WorktreeHooks({ logDir })
    const config = { run: `node ${JSON.stringify(hook)}`, watch: ["watched.txt"] }
    const ctx = context(worktree, path.join(root, "main"))

    assert.equal((await hooks.prepare(config, ctx)).ok, true)
    assert.equal((await hooks.ensurePrepared(config, ctx)).ok, true)
    assert.deepEqual(readFileSync(counter, "utf8").trim().split("\n"), ["prepare"])

    writeFileSync(path.join(worktree, "watched.txt"), "fail")
    const failed = await hooks.ensurePrepared(config, ctx)
    assert.equal(failed.ok, false)
    if (!failed.ok) assert.match(failed.tail, /marker-failure/)
    assert.deepEqual(readFileSync(counter, "utf8").trim().split("\n"), ["prepare", "prepare"])

    // No successful preparation exists: retrying runs prepare again.
    writeFileSync(path.join(worktree, "watched.txt"), "ok")
    assert.equal((await hooks.ensurePrepared(config, ctx)).ok, true)
    assert.equal((await hooks.ensurePrepared(config, ctx)).ok, true)
    assert.deepEqual(readFileSync(counter, "utf8").trim().split("\n"), ["prepare", "prepare", "prepare"])

    const cleaned = await hooks.cleanup(config, ctx)
    assert.equal(cleaned.ok, true)
    assert.equal(readFileSync(counter, "utf8").trim().split("\n").at(-1), "cleanup")
  })
})
