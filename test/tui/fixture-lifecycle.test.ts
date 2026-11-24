import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { it } from "node:test"
import { gitFixture } from "../support/git.ts"
import { cleanupStack, fixtureEnvironment } from "./fixture-lifecycle.ts"

it("initializes Git with only fixture configuration, despite inherited repository and config overrides", () => {
  const root = mkdtempSync(path.join(tmpdir(), "dev-rover-git-isolation-"))
  try {
    const env = fixtureEnvironment(root, {
      ...process.env, GIT_DIR: path.join(root, "wrong"), GIT_INDEX_FILE: path.join(root, "wrong-index"),
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "true",
      GIT_TEMPLATE_DIR: path.join(root, "custom-template"), git_work_tree: path.join(root, "wrong"),
    })
    mkdirSync(env.GIT_TEMPLATE_DIR!)
    const fixture = gitFixture("app", { root, env })
    assert.equal(realpathSync(fixture.git(fixture.project, "rev-parse", "--show-toplevel")), realpathSync(fixture.project))
    assert.equal(fixture.git(fixture.project, "log", "-1", "--format=%s"), "init")
    assert.equal(fixture.git(fixture.origin, "rev-parse", "main"), fixture.git(fixture.project, "rev-parse", "HEAD"))
    assert.equal(Object.keys(env).some((key) => /^GIT_(DIR|INDEX_FILE|CONFIG_KEY|WORK_TREE)/i.test(key)), false)
    assert.equal(env.GIT_TEMPLATE_DIR, path.join(root, "git-template"))
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

it("attempts all registered cleanup after partial setup even if a teardown throws or hangs", async () => {
  const cleanup = cleanupStack(10)
  const released: string[] = []
  cleanup.add("root", () => { released.push("root") })
  cleanup.add("server", () => new Promise(() => {}))
  cleanup.add("terminal", () => { throw new Error("cannot close") })
  await assert.rejects(cleanup.close(), (error: AggregateError) => {
    assert.match(String(error.errors[0]), /terminal.*cannot close/)
    assert.match(String(error.errors[1]), /server.*timed out/)
    return true
  })
  assert.deepEqual(released, ["root"])
})
