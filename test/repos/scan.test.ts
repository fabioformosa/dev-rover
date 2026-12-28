import assert from "node:assert/strict"
import { cpSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { originOf, scanRepos, slugOf } from "../../src/repos/scan.ts"
import { git, gitFixture, setRemoteUrl } from "../support/git.ts"
import { tempDir } from "../support/temp.ts"

/** A workspace that holds the clones of two projects, like a hub. */
function workspace() {
  const root = tempDir("dev-rover-ws-")
  const repos = path.join(root, "repos")
  mkdirSync(repos, { recursive: true })
  const billing = gitFixture("billing-service")
  const onboarding = gitFixture("s-onboarding-service")
  const clone = (name: string, source: ReturnType<typeof gitFixture>, parent = repos) => {
    const dir = path.join(parent, name)
    cpSync(source.project, dir, { recursive: true })
    setRemoteUrl(dir, source.origin)
    return dir
  }
  clone("billing-service", billing)
  clone("s-onboarding-service", onboarding)
  return { root, repos, billing, onboarding, clone }
}

describe("repos/scan: the project root", { concurrency: true }, () => {
  it("names the project repository by its origin slug, not by the folder", () => {
    const fx = gitFixture("app")
    const hits = scanRepos(fx.project)

    assert.equal(hits.length, 1)
    assert.equal(hits[0]!.name, "app")
    assert.equal(hits[0]!.path, fx.project)
    assert.equal(hits[0]!.root, true)
    assert.match(hits[0]!.origin!, /app\.git$/)
  })

  it("reports a directory without .git as no repository at all", () => {
    const fx = gitFixture("app")
    const empty = tempDir("dev-rover-plain-")

    assert.deepEqual(scanRepos(empty), [])
    assert.equal(originOf(empty), undefined)
    assert.ok(scanRepos(fx.project).length > 0)
  })
})

describe("repos/scan: the roots", { concurrency: true }, () => {
  it("finds the clones under the configured roots and ignores everything else", () => {
    const ws = workspace()
    mkdirSync(path.join(ws.repos, "notes"))
    writeFileSync(path.join(ws.repos, "notes", "todo.md"), "not a repository\n")

    const hits = scanRepos(ws.root, { roots: ["repos"] })

    assert.deepEqual(hits.map((hit) => hit.name).sort((a, b) => a.localeCompare(b)), ["billing-service", "s-onboarding-service"])
    assert.equal(hits.find((hit) => hit.name === "billing-service")!.path, path.join(ws.repos, "billing-service"))
  })

  it("never descends into a repository, so a nested clone is found only on request", () => {
    const ws = workspace()
    ws.clone("nested-lib", ws.billing, path.join(ws.repos, "billing-service"))

    assert.deepEqual(scanRepos(ws.root, { roots: ["repos"] }).map((hit) => hit.name).sort((a, b) => a.localeCompare(b)), ["billing-service", "s-onboarding-service"])
    assert.deepEqual(
      scanRepos(ws.root, { roots: ["repos"], descend_into_repos: true }).map((hit) => path.relative(ws.root, hit.path).split(path.sep).join("/")).sort((a, b) => a.localeCompare(b)),
      ["repos/billing-service", "repos/billing-service/nested-lib", "repos/s-onboarding-service"],
    )
  })

  it("stops at the configured depth", () => {
    const ws = workspace()
    const deep = path.join(ws.repos, "team", "area")
    mkdirSync(deep, { recursive: true })
    ws.clone("billing-service", ws.billing, deep)

    assert.deepEqual(scanRepos(ws.root, { roots: ["repos"], depth: 2 }).map((hit) => hit.name).sort((a, b) => a.localeCompare(b)), ["billing-service", "s-onboarding-service"])
    assert.ok(scanRepos(ws.root, { roots: ["repos"], depth: 3 }).some((hit) => hit.path.endsWith(path.join("area", "billing-service"))))
  })

  it("leaves out the paths excluded by a glob", () => {
    const ws = workspace()

    assert.deepEqual(
      scanRepos(ws.root, { roots: ["repos"], exclude: ["repos/s-onboarding-*"] }).map((hit) => hit.name),
      ["billing-service"],
    )
  })

  it("skips the directory names of the default list, and accepts its own", () => {
    const ws = workspace()
    mkdirSync(path.join(ws.repos, "node_modules", "some-dep"), { recursive: true })
    cpSync(ws.billing.project, path.join(ws.repos, "node_modules", "some-dep"), { recursive: true })
    setRemoteUrl(path.join(ws.repos, "node_modules", "some-dep"), ws.billing.origin)

    assert.equal(scanRepos(ws.root, { roots: ["repos"] }).some((hit) => hit.path.includes("node_modules")), false)
    assert.equal(
      scanRepos(ws.root, { roots: ["repos"], skip: [] }).some((hit) => hit.path.includes("node_modules")),
      true,
    )
  })
})

describe("repos/scan: identity", { concurrency: true }, () => {
  it("reads the origin of a worktree, whose .git is a file", () => {
    const ws = workspace()
    const worktree = path.join(ws.root, "worktrees", "onboarding")
    mkdirSync(path.dirname(worktree), { recursive: true })
    git(path.join(ws.repos, "s-onboarding-service"), "worktree", "add", "--quiet", worktree)

    assert.equal(originOf(worktree), ws.onboarding.origin)
  })

  it("derives the slug from the shapes a remote can have", () => {
    assert.equal(slugOf("git@ssh.bitbucket.org:ddgstealth/s-onboarding-service.git"), "s-onboarding-service")
    assert.equal(slugOf("https://github.com/acme/web-portal-ui"), "web-portal-ui")
    assert.equal(slugOf("https://github.com/acme/web-portal-ui.git/"), "web-portal-ui")
    assert.equal(slugOf("C:\\repos\\billing-model"), "billing-model")
    assert.equal(slugOf("   "), undefined)
  })
})
