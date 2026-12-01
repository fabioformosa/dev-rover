import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { ShellChecks } from "../../src/adapters/checks.ts"
import { shell } from "../../src/adapters/exec.ts"
import { CommandRelease, OperationRelease, ReleaseByRepo, SkillRelease, type SkillRun } from "../../src/adapters/release.ts"
import type { Workspace } from "../../src/engine/types.ts"
import { tempDir } from "../support/temp.ts"

function scratch() {
  const dir = tempDir("dev-rover-cmd-")
  const script = (name: string, body: string) => {
    writeFileSync(path.join(dir, name), body)
    return `node ${name}`
  }
  const workspace: Workspace = { repo: "lib", path: dir, branch: "dev-rover/DR-1-x", baseSha: "base" }
  return { dir, script, workspace }
}

describe("process helper", () => {
  it("survives a command that exits without reading its input", async () => {
    const { script, dir } = scratch()
    const result = await shell(script("quick.mjs", "process.exit(0)"), { cwd: dir, input: "x".repeat(4_000_000) })

    assert.equal(result.code, 0)
  })

  it("kills a command and its children when the time is up", async () => {
    const { script, dir } = scratch()
    script("child.mjs", "setTimeout(() => {}, 60_000)")
    const parent = script("parent.mjs", `import { spawn } from "node:child_process"; spawn("node", ["child.mjs"], { stdio: "inherit" }); setTimeout(() => {}, 60_000)`)
    const started = Date.now()

    const result = await shell(parent, { cwd: dir, timeout: 1_000 })

    assert.equal(result.killed, "timeout")
    assert.equal(result.code, 124)
    assert.ok(Date.now() - started < 20_000, "it does not wait for the children")
  })

  it("kills a command when the run is stopped", async () => {
    const { script, dir } = scratch()
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 300)

    const result = await shell(script("long.mjs", "setTimeout(() => {}, 60_000)"), { cwd: dir, signal: controller.signal })

    assert.equal(result.killed, "aborted")
  })
})

describe("shell checks", () => {
  it("runs each check in the workspace, with the tail and the full log of a failure", async () => {
    const { dir, script, workspace } = scratch()
    const checks = new ShellChecks({ logDir: path.join(dir, "logs") })
    const ok = script("ok.mjs", "console.log('fine')")
    const failing = script("fail.mjs", "console.log('line 1'); console.error('expected 3, got 2'); process.exit(1)")

    const results = await checks.run(workspace, [{ id: "build", run: ok }, { id: "test", run: failing }, { id: "sonar", run: failing, blocking: false }])

    assert.deepEqual(results.map((r) => [r.id, r.ok, r.blocking]), [["build", true, true], ["test", false, true], ["sonar", false, false]])
    assert.match(results[1]!.tail!, /expected 3, got 2/)
    assert.match(readFileSync(results[1]!.logPath!, "utf8"), /line 1[\s\S]*exit 1/)
    assert.match(results[0]!.tail!, /fine/, "a passing check carries its tail too: the review brief shows it")
    assert.match(readFileSync(results[0]!.logPath!, "utf8"), /exit 0/)
  })
})

describe("command release", () => {
  const input = { taskId: "DR-1", repo: "lib", leg: 1, mainBranch: "main", params: { kind: "snapshot" } }

  it("hands the input over as JSON on stdin and reads the publication from stdout", async () => {
    const { script, workspace } = scratch()
    const publish = script("publish.mjs", `
      let raw = ""; for await (const chunk of process.stdin) raw += chunk
      const input = JSON.parse(raw)
      console.log(JSON.stringify({ status: "published", summary: input.params.kind + " of " + input.sha, artifacts: [{ name: input.repo, version: "1.0.0-SNAPSHOT" }] }))`)
    const release = new CommandRelease({ publish }, () => workspace.path)

    const publication = await release.publish({ ...input, workspace, sha: "abc123" })

    assert.deepEqual(publication, { status: "published", summary: "snapshot of abc123", artifacts: [{ name: "lib", version: "1.0.0-SNAPSHOT" }] })
  })

  it("turns a non-zero exit or an answer that is not JSON into a failed publication", async () => {
    const { script, workspace } = scratch()
    const crash = new CommandRelease({ publish: script("crash.mjs", "console.error('registry down'); process.exit(2)") }, () => workspace.path)
    const prose = new CommandRelease({ publish: { run: script("prose.mjs", "console.log('done!')") } }, () => workspace.path)

    const failed = await crash.publish({ ...input, workspace, sha: "s" })
    const garbled = await prose.publish({ ...input, workspace, sha: "s" })

    assert.equal(failed.status, "failed")
    assert.match(failed.summary, /registry down/)
    assert.equal(garbled.status, "failed")
    assert.match(garbled.summary, /did not answer a publication as JSON/)
  })

  it("checks before the run and previews at the gate when the commands exist", async () => {
    const { script, workspace } = scratch()
    const release = new CommandRelease({
      publish: script("p.mjs", ""),
      check: script("check.mjs", "console.log('main publishes no snapshot'); process.exit(1)"),
      preview: script("preview.mjs", "console.log('lib 1.4.0')"),
    }, () => workspace.path)
    const bare = new CommandRelease({ publish: script("p2.mjs", "") }, () => workspace.path)

    assert.equal(await release.check(input), "main publishes no snapshot")
    assert.equal(await release.preview({ ...input, workspace }), "lib 1.4.0")
    assert.equal(await bare.check(input), undefined)
    assert.equal(await bare.preview({ ...input, workspace }), "")
  })

  it("picks the release logic of each repository", async () => {
    const { script, workspace } = scratch()
    const lib = new CommandRelease({ publish: script("lib.mjs", "console.log(JSON.stringify({ status: 'published', summary: 'lib', artifacts: [] }))") }, () => workspace.path)
    const byRepo = new ReleaseByRepo((repo) => (repo === "lib" ? lib : undefined))

    assert.equal((await byRepo.publish({ ...input, workspace, sha: "s" })).summary, "lib")
    assert.match((await byRepo.publish({ ...input, repo: "app", workspace, sha: "s" })).summary, /no release adapter is configured for app/)
  })

  it("refuses options it cannot use", () => {
    assert.throws(() => new CommandRelease({}, () => "."), /options\.publish must be a command/)
    assert.throws(() => new SkillRelease({}, undefined, () => "."), /options\.skill must name the skill/)
  })
})

describe("skill release", () => {
  const input = { taskId: "DR-1", repo: "lib", leg: 1, mainBranch: "main", params: { kind: "release" } }
  const workspace: Workspace = { repo: "lib", path: "/worktrees/DR-1/lib", branch: "dev-rover/DR-1", baseSha: "base" }

  /** The session side: records each run and answers from a script. */
  function runner(answer: (run: SkillRun) => unknown) {
    const runs: SkillRun[] = []
    return {
      runs,
      runSkill: async (run: SkillRun) => {
        runs.push(run)
        const value = answer(run)
        if (value instanceof Error) throw value
        return value
      },
    }
  }

  it("reports a useful refusal when a release check returns a non-text reason", async () => {
    const skill = new SkillRelease({ skill: "s" }, runner(() => ({ ok: false, reason: {} })), () => ".")
    const operation = new OperationRelease({
      adapter: "fake",
      options: { operations: { check: { tool: "check" }, publish: { tool: "publish" } } },
      invoker: { invoke: async () => ({ ok: false, reason: {} }) },
      repoDir: () => ".",
    })
    assert.equal(await skill.check(input), "the release skill refuses, without a reason")
    assert.equal(await operation.check(input), "the release logic of fake refuses, without a reason")
  })

  it("asks the skill to publish the commit in the leg's worktree, and reads the publication", async () => {
    const sessions = runner(() => ({ status: "published", summary: "lib 2.0.0", artifacts: [{ name: "lib", version: "2.0.0" }], notes: "3 consumers to update" }))
    const release = new SkillRelease({ skill: "pnb-library-release", model: "github-copilot/gpt-6.1-terra#high", timeout: 30 }, sessions, () => "/repos/lib")

    const publication = await release.publish({ ...input, workspace, sha: "abc123" })

    assert.deepEqual(publication, { status: "published", summary: "lib 2.0.0", artifacts: [{ name: "lib", version: "2.0.0" }], notes: "3 consumers to update" })
    const run = sessions.runs[0]!
    assert.equal(run.skill, "pnb-library-release")
    assert.equal(run.operation, "publish")
    assert.equal(run.directory, workspace.path)
    assert.deepEqual(run.input, { ...input, sha: "abc123" })
    assert.equal(run.model, "github-copilot/gpt-6.1-terra#high")
    assert.equal(run.timeout, 30 * 60_000)
  })

  it("checks in the repository before the run, and previews in the worktree at the gate", async () => {
    const sessions = runner((run) => (run.operation === "check" ? { ok: false, reason: "main publishes no snapshot: use --release.kind=release" } : { preview: "lib 2.0.0: changelog…" }))
    const release = new SkillRelease({ skill: "pnb-library-release" }, sessions, () => "/repos/lib")

    assert.equal(await release.check(input), "main publishes no snapshot: use --release.kind=release")
    assert.equal(await release.preview({ ...input, workspace }), "lib 2.0.0: changelog…")
    assert.deepEqual(sessions.runs.map((run) => [run.operation, run.directory]), [["check", "/repos/lib"], ["preview", workspace.path]])
  })

  it("skips the check and the preview when they are turned off", async () => {
    const sessions = runner(() => ({ ok: true }))
    const release = new SkillRelease({ skill: "s", check: false, preview: false }, sessions, () => ".")

    assert.equal(await release.check(input), undefined)
    assert.equal(await release.preview({ ...input, workspace }), "")
    assert.equal(sessions.runs.length, 0)
  })

  it("never takes an unclear answer or a session that did not finish for a success", async () => {
    const prose = new SkillRelease({ skill: "s" }, runner(() => "I released it!"), () => ".")
    const broken = new SkillRelease({ skill: "s" }, runner(() => new Error("did not finish within 60 minutes")), () => ".")
    const none = new SkillRelease({ skill: "s" }, undefined, () => ".")

    assert.equal((await prose.publish({ ...input, workspace, sha: "s" })).status, "failed")
    assert.match((await broken.publish({ ...input, workspace, sha: "s" })).summary, /did not finish within 60 minutes/)
    assert.match(String(await prose.check(input)), /did not answer the check/)
    assert.match(String(await broken.check(input)), /could not check/)
    assert.match((await none.publish({ ...input, workspace, sha: "s" })).summary, /cannot open the session/)
  })
})
