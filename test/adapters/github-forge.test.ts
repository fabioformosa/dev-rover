import assert from "node:assert/strict"
import { it } from "node:test"
import { githubForge, githubRepository } from "../../presets/github/forge.ts"
import { git, gitFixture } from "../support/git.ts"

const head = "dev-rover/ABC-1"
const base = "main"
const sha = "a".repeat(40)
const mergeSha = "b".repeat(40)
const url = "https://github.com/acme/app/pull/7"
const input = { head, base, sha, title: "ABC-1: Title with spaces", body: "line one\nline two" }
const record = { number: 7, html_url: url, state: "open", head: { ref: head, sha, repo: { full_name: "acme/app" } }, base: { ref: base, repo: { full_name: "acme/app" } } }

it("creates a PR with a JSON body and reads the actual squash-merge SHA", async () => {
  const forge = githubForge("acme/app", async (args, stdin) => {
    if (args.includes("POST")) {
      assert.deepEqual(JSON.parse(stdin!), { head, base, title: input.title, body: input.body })
      return record
    }
    if (args.includes("--slurp")) {
      assert.ok(args.includes(`head=acme:${head}`))
      return [[]]
    }
    assert.equal(args[0], "repos/acme/app/pulls/7")
    return { ...record, state: "closed", merged: true, merge_commit_sha: mergeSha }
  })
  assert.deepEqual(await forge.open(input), { number: 7, url })
  assert.deepEqual(await forge.read({ number: 7, url, head, base }), { status: "merged", headSha: sha, mergeSha })
})

it("recovers a matching PR without creating another one and rejects a mismatched PR", async () => {
  const forge = githubForge("acme/app", async (args) => {
    assert.ok(!args.includes("POST"))
    return args.includes("--slurp")
      ? [[{ ...record, state: "closed", merged_at: "2026-01-01T00:00:00Z" }]]
      : { ...record, base: { ...record.base, ref: "other" } }
  })
  assert.deepEqual(await forge.open(input), { number: 7, url })
  await assert.rejects(forge.read({ number: 7, url, head, base }), /unexpected pull request/)
})

it("requires one GitHub repository for both fetching and pushing", async () => {
  const { project } = gitFixture("app")
  git(project, "remote", "set-url", "origin", "git@github.com:acme/app.git")
  assert.equal(await githubRepository(project), "acme/app")
  git(project, "remote", "set-url", "--push", "origin", "https://github.com/acme/other.git")
  await assert.rejects(githubRepository(project), /same origin repository/)
})
