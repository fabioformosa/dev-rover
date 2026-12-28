import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { contentFingerprint } from "../../src/adapters/fingerprint.ts"
import { git, gitFixture } from "../support/git.ts"

describe("content fingerprint", { concurrency: true }, () => {
  it("follows the files a check sees, committed or not, and never the ignored ones", async () => {
    const { project } = gitFixture("app")
    writeFileSync(path.join(project, ".gitignore"), "build/\n")
    const clean = await contentFingerprint(project)

    assert.equal(await contentFingerprint(project), clean, "the same content, the same fingerprint")
    writeFileSync(path.join(project, "build.log"), "")
    const untracked = await contentFingerprint(project)
    assert.notEqual(untracked, clean, "an untracked file counts")

    git(project, "add", ".")
    git(project, "commit", "--quiet", "-m", "add the log")
    assert.equal(await contentFingerprint(project), untracked, "committing does not change the content")

    writeFileSync(path.join(project, "README.md"), "# changed\n")
    assert.notEqual(await contentFingerprint(project), untracked, "an edit not committed counts")
  })

  it("ignores what .gitignore ignores, and leaves the real index alone", async () => {
    const { project } = gitFixture("app")
    writeFileSync(path.join(project, ".gitignore"), "node_modules/\n")
    git(project, "add", ".gitignore")
    git(project, "commit", "--quiet", "-m", "ignore")
    const before = await contentFingerprint(project)

    writeFileSync(path.join(project, "notes.txt"), "draft\n")
    const status = git(project, "status", "--porcelain")
    await contentFingerprint(project)
    assert.equal(git(project, "status", "--porcelain"), status, "nothing was staged in the real index")

    git(project, "clean", "--quiet", "-f")
    mkdirSync(path.join(project, "node_modules"))
    writeFileSync(path.join(project, "node_modules", "x.js"), "")
    assert.equal(await contentFingerprint(project), before)
  })

  it("says the run was stopped when the stop killed git, not that git failed on the index", async () => {
    const { project } = gitFixture("app")
    const controller = new AbortController()
    controller.abort()

    await assert.rejects(contentFingerprint(project, controller.signal), /the run was stopped/)
  })
})
