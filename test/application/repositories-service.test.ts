import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { RepositoriesService, type RepositoriesOutcome, type RepositoriesPreviewOutcome } from "../../src/application/repositories-service.ts"
import { RepositoriesResponseSchema, type RepositoriesResponse } from "../../src/ui/contracts/index.ts"
import { makeDirLink } from "../ui/project-fixtures.ts"
import { tempDir } from "../support/temp.ts"

interface Workspace {
  readonly root: string
  readonly home: string
  readonly xdg: string
  readonly env: Record<string, string>
  readonly registryPath: string
  readonly projectDir: string
  write(relative: string, content: unknown): string
  git(relative: string, files: Record<string, string>): void
  registry(kind: "single" | "hub", name?: string): void
  service(): RepositoriesService
}

function workspace(kind: "single" | "hub", projectName = kind === "single" ? "app" : "hub"): Workspace {
  const root = tempDir("dev-rover-repositories-")
  const home = path.join(root, "home")
  const xdg = path.join(root, "xdg")
  const projectDir = path.join(root, projectName)
  mkdirSync(projectDir, { recursive: true })
  if (kind === "single") mkdirSync(path.join(projectDir, ".git"), { recursive: true })
  const env = { XDG_CONFIG_HOME: xdg }
  const registryPath = path.join(xdg, "dev-rover", "projects.json")
  const write = (relative: string, content: unknown): string => {
    const file = path.join(projectDir, relative)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2))
    return file
  }
  const git = (relative: string, files: Record<string, string>): void => {
    const gitDir = path.join(projectDir, relative, ".git")
    mkdirSync(gitDir, { recursive: true })
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(gitDir, file)
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, content)
    }
  }
  return {
    root,
    home,
    xdg,
    env,
    registryPath,
    projectDir,
    write,
    git,
    registry(projectKind, name = projectName) {
      mkdirSync(path.dirname(registryPath), { recursive: true })
      writeFileSync(registryPath, JSON.stringify({
        version: 1,
        activeProjectId: "p_project",
        projects: [{ id: "p_project", name, path: projectDir, kind: projectKind }],
      }))
    },
    service() {
      return new RepositoriesService({ registryPath, env, home })
    },
  }
}

const minimal = { tracker: { adapter: "local-md" } }

function responseOf(outcome: RepositoriesOutcome | RepositoriesPreviewOutcome): RepositoriesResponse {
  assert.equal(outcome.kind, "response", JSON.stringify(outcome))
  if (outcome.kind !== "response") throw new Error("expected response")
  return RepositoriesResponseSchema.parse(outcome.response)
}

describe("RepositoriesService single repository", () => {
  it("lists the root repository with detected branch, merged checks with per-check sources, hook, overrides and owning files", async () => {
    const ws = workspace("single")
    ws.git("", {
      HEAD: "ref: refs/heads/feature-x\n",
      "refs/remotes/origin/HEAD": "ref: refs/remotes/origin/trunk\n",
    })
    ws.write(".dev-rover/config.jsonc", `// keep\n${JSON.stringify({ ...minimal, repos: { discovery: { roots: ["."] } } }, null, 2)}`)
    ws.write("package.json", { scripts: { build: "tsc", test: "node --test" } })
    ws.write(".dev-rover/repo.jsonc", JSON.stringify({
      vcs: { main_branch: "release" },
      checks: [{ id: "test", run: "vitest" }],
      worktree: { run: "npm install", watch: ["package.json"], timeout: "10m" },
    }))
    ws.registry("single")

    const body = responseOf(await ws.service().list("p_project"))
    assert.equal(body.project.kind, "single")
    assert.equal(body.repositories.length, 1)
    const repo = body.repositories[0]!
    assert.equal(repo.kind, "root")
    assert.equal(repo.path, ".")
    assert.equal(repo.hasHubLayer, false)
    assert.equal(repo.origin, null)
    assert.equal(repo.files.project, ".dev-rover/config.jsonc")
    assert.equal(repo.files.hub, null)
    assert.equal(repo.files.repo, ".dev-rover/repo.jsonc")
    assert.equal(repo.targetBranch.effective, "release")
    assert.equal(repo.targetBranch.detected, "trunk")
    assert.equal(repo.targetBranch.detectedFrom, "origin-head")
    assert.equal(repo.targetBranch.source, ".dev-rover/repo.jsonc")
    assert.equal(repo.targetBranch.layer, "repo")
    assert.equal(repo.targetBranch.owningFile, ".dev-rover/repo.jsonc")
    assert.equal(repo.targetBranch.explicitlyConfigured, true)

    assert.deepEqual(repo.detectedChecks.map((check) => [check.id, check.run, check.detected, check.configured]), [
      ["build", "npm run build", true, false],
      ["test", "npm test", true, false],
    ])
    assert.deepEqual(repo.checks.map((check) => [check.id, check.run, check.detected, check.configured, check.overridden, check.source]), [
      ["build", "npm run build", true, false, false, "detected: package.json"],
      ["test", "vitest", true, true, true, ".dev-rover/repo.jsonc"],
    ])
    assert.equal(repo.worktree.effective.run, "npm install")
    assert.deepEqual(repo.worktree.effective.watch, ["package.json"])
    assert.equal(repo.worktree.effective.timeout, "10m")
    assert.equal(repo.worktree.owningFile, ".dev-rover/repo.jsonc")
    assert.equal(repo.worktree.source, ".dev-rover/repo.jsonc")
    assert.equal(repo.worktree.run.provenance.at(-1)?.layer, "repo")
    assert.ok(repo.overrides.some((entry) => entry.path === "worktree.run" && entry.layer === "repo"))
    const mainSetting = repo.settings.find((setting) => setting.path === "vcs.main_branch")
    assert.equal(mainSetting?.value, "release")
    assert.equal(mainSetting?.owningFile, ".dev-rover/repo.jsonc")
    const mergeSetting = repo.settings.find((setting) => setting.path === "vcs.merge.mode")
    assert.equal(mergeSetting?.value, "local-merge")
    assert.equal(mergeSetting?.source, "default")
    assert.equal(repo.problems.length, 0)
  })

  it("falls back to the current branch and finally main when no origin HEAD exists", async () => {
    const ws = workspace("single")
    ws.git("", { HEAD: "ref: refs/heads/work-tree\n" })
    ws.write(".dev-rover/config.jsonc", JSON.stringify(minimal))
    ws.registry("single")
    const body = responseOf(await ws.service().list("p_project"))
    assert.equal(body.repositories[0]!.targetBranch.detected, "work-tree")
    assert.equal(body.repositories[0]!.targetBranch.detectedFrom, "current-branch")
    assert.equal(body.repositories[0]!.targetBranch.effective, "work-tree")
    assert.equal(body.repositories[0]!.targetBranch.source, "detected")

    const fallback = workspace("single")
    fallback.write(".dev-rover/config.jsonc", JSON.stringify(minimal))
    fallback.registry("single")
    const fallbackBody = responseOf(await fallback.service().list("p_project"))
    assert.equal(fallbackBody.repositories[0]!.targetBranch.detected, "main")
    assert.equal(fallbackBody.repositories[0]!.targetBranch.detectedFrom, "fallback")
  })

  it("supports explicit checks: [] as no checks while still listing detected checks", async () => {
    const ws = workspace("single")
    ws.write(".dev-rover/config.jsonc", JSON.stringify(minimal))
    ws.write("package.json", { scripts: { test: "node --test" } })
    ws.write(".dev-rover/repo.jsonc", JSON.stringify({ checks: [] }))
    ws.registry("single")

    const repo = responseOf(await ws.service().list("p_project")).repositories[0]!
    assert.deepEqual(repo.checks, [])
    assert.equal(repo.checksCleared, true)
    assert.deepEqual(repo.detectedChecks.map((check) => check.id), ["test"])
  })
})

describe("RepositoriesService hub repositories and problems", () => {
  it("lists root and child repositories with origin, relative path, kind, hub/repo precedence and isolation", async () => {
    const ws = workspace("hub")
    ws.write(".dev-rover/config.jsonc", JSON.stringify({
      ...minimal,
      vcs: { merge: { mode: "pull-request" } },
      repos: { discovery: { roots: ["."], skip: ["node_modules"], aliases: { "the web": "web" } } },
    }))
    ws.git("repos/web", { HEAD: "ref: refs/heads/feature\n", "refs/remotes/origin/HEAD": "ref: refs/remotes/origin/develop\n", config: '[remote "origin"]\n\turl = https://github.com/acme/web.git\n' })
    ws.write("repos/web/package.json", { scripts: { lint: "eslint .", test: "node --test" } })
    ws.write(".dev-rover/repos/web.jsonc", JSON.stringify({ checks: [{ id: "test", run: "hub-test" }], vcs: { push_branch: false } }))
    ws.write("repos/web/.dev-rover/repo.jsonc", JSON.stringify({ checks: [{ id: "lint", run: "repo-lint" }, { id: "e2e", run: "playwright" }] }))
    ws.git("repos/api", { HEAD: "ref: refs/heads/main\n", config: '[remote "origin"]\n\turl = git@github.com:acme/api.git\n' })
    ws.write("repos/api/pom.xml", "<project/>")
    ws.write("repos/api/.dev-rover/repo.jsonc", "{ not valid jsonc")
    ws.registry("hub")

    const body = responseOf(await ws.service().list("p_project", "web"))
    assert.equal(body.project.kind, "hub")
    assert.deepEqual(body.repositories.map((repo) => [repo.id, repo.path, repo.kind, repo.hasHubLayer]), [
      ["hub", ".", "root", false],
      ["api", "repos/api", "child", true],
      ["web", "repos/web", "child", true],
    ])
    const web = body.repositories.find((repo) => repo.id === "web")!
    assert.equal(web.origin, "https://github.com/acme/web.git")
    assert.equal(web.files.hub, ".dev-rover/repos/web.jsonc")
    assert.equal(web.files.repo, "repos/web/.dev-rover/repo.jsonc")
    assert.equal(web.targetBranch.effective, "develop")
    assert.equal(web.valid, true)
    assert.deepEqual(web.checks.map((check) => [check.id, check.run, check.source, check.layer, check.overridden]), [
      ["lint", "repo-lint", "repos/web/.dev-rover/repo.jsonc", "repo", true],
      ["test", "hub-test", ".dev-rover/repos/web.jsonc", "hub", true],
      ["e2e", "playwright", "repos/web/.dev-rover/repo.jsonc", "repo", false],
    ])
    const push = web.settings.find((setting) => setting.path === "vcs.push_branch")!
    assert.equal(push.value, false)
    assert.equal(push.owningFile, ".dev-rover/repos/web.jsonc")
    assert.equal(push.layer, "hub")
    assert.equal(push.provenance[0]?.layer, "hub")
    assert.ok(web.overrides.some((entry) => entry.layer === "hub" && entry.path === "vcs.push_branch"))

    const api = body.repositories.find((repo) => repo.id === "api")!
    assert.equal(api.valid, false)
    assert.deepEqual(api.detectedChecks.map((check) => check.id), ["verify"])
    assert.ok(api.problems.length > 0)
    assert.equal(api.problems.every((problem) => problem.editable && !problem.readOnly), true)
    assert.equal(api.problems[0]?.owningFile, "repos/api/.dev-rover/repo.jsonc")
    assert.equal(body.valid, false)
    assert.equal(body.selectedRepository, "web")
    assert.equal(body.context.repository?.name, "web")
  })

  it("lists a hub without selecting a repository and still shows every repository", async () => {
    const ws = workspace("hub")
    ws.write(".dev-rover/config.jsonc", JSON.stringify(minimal))
    ws.git("repos/alpha", { HEAD: "ref: refs/heads/main\n" })
    ws.registry("hub")
    const body = responseOf(await ws.service().list("p_project"))
    assert.equal(body.selectedRepository, null)
    assert.deepEqual(body.repositories.map((repo) => repo.id), ["hub", "alpha"])
    assert.equal(body.context.repositoryPending, true)
    assert.equal(body.repositories[1]!.kind, "child")
  })

  it("rejects unknown and unsafe selectors", async () => {
    const ws = workspace("hub")
    ws.write(".dev-rover/config.jsonc", JSON.stringify(minimal))
    ws.git("repos/alpha", { HEAD: "ref: refs/heads/main\n" })
    ws.registry("hub")
    const service = ws.service()
    assert.equal((await service.list("p_missing")).kind, "unknown-project")
    assert.equal((await service.list("p_project", "gamma")).kind, "unknown-repository")
    assert.equal((await service.list("p_project", "../alpha")).kind, "unsafe-repository")
    assert.equal((await service.list("p_project", "a/b")).kind, "unsafe-repository")
  })
})

describe("RepositoriesService candidate preview", () => {
  it("refreshes the repository list from draft discovery edits in memory without writing", async () => {
    const ws = workspace("hub")
    const original = `// discovery comment\n${JSON.stringify({ ...minimal, repos: { discovery: { roots: ["repos"], skip: ["node_modules"] } } }, null, 2)}\n`
    ws.write(".dev-rover/config.jsonc", original)
    ws.git("repos/alpha", { HEAD: "ref: refs/heads/main\n" })
    ws.git("services/beta", { HEAD: "ref: refs/heads/develop\n" })
    ws.registry("hub")
    const service = ws.service()

    const before = responseOf(await service.list("p_project"))
    assert.deepEqual(before.repositories.map((repo) => repo.id), ["hub", "alpha"])

    const preview = await service.preview("p_project", undefined, {
      edits: [{ kind: "set", layer: "project", path: "repos.discovery.roots", value: ["repos", "services"] }],
    })
    const after = responseOf(preview)
    assert.deepEqual(after.repositories.map((repo) => repo.id), ["hub", "alpha", "beta"])
    assert.equal(readFileSync(path.join(ws.projectDir, ".dev-rover", "config.jsonc"), "utf8"), original)
    assert.equal(JSON.stringify(after).includes("discovery comment"), false)
  })

  it("rejects escaping, absolute or symlinked discovery roots with a property-path issue", async () => {
    const ws = workspace("hub")
    ws.write(".dev-rover/config.jsonc", JSON.stringify(minimal))
    ws.registry("hub")
    const outside = path.join(ws.root, "outside")
    mkdirSync(outside, { recursive: true })
    makeDirLink(outside, path.join(ws.projectDir, "linked-outside"))
    const service = ws.service()
    for (const root of ["../outside", outside, "linked-outside"]) {
      const outcome = await service.preview("p_project", undefined, {
        edits: [{ kind: "set", layer: "project", path: "repos.discovery.roots", value: [root] }],
      })
      assert.equal(outcome.kind, "invalid", root)
      if (outcome.kind === "invalid") {
        assert.ok(outcome.issues.some((issue) => issue.path === "repos.discovery.roots"), JSON.stringify(outcome.issues))
      }
      assert.equal(existsSync(path.join(ws.projectDir, ".dev-rover", "repos")), false)
    }
  })

  it("validates repository edits across project, hub and repo files and surfaces merge-mode tightening", async () => {
    const ws = workspace("hub")
    ws.write(".dev-rover/config.jsonc", JSON.stringify({ ...minimal, vcs: { merge: { mode: "pull-request" } } }))
    ws.git("repos/web", { HEAD: "ref: refs/heads/main\n" })
    ws.registry("hub")
    const outcome = await ws.service().preview("p_project", "web", {
      edits: [{ kind: "set", layer: "repo", path: "vcs.merge.mode", value: "local-merge" }],
    })
    const body = responseOf(outcome)
    const web = body.repositories.find((repo) => repo.id === "web")!
    assert.equal(web.valid, false)
    assert.ok(web.problems.some((problem) => problem.path === "vcs.merge.mode" && problem.editable))
  })

  it("edits the hub root repository in its own .dev-rover/repo.jsonc without touching child checkouts", async () => {
    const ws = workspace("hub")
    ws.write(".dev-rover/config.jsonc", JSON.stringify(minimal))
    ws.write(".dev-rover/repos/hub.jsonc", JSON.stringify({ vcs: { push_branch: false } }))
    ws.git("repos/web", { HEAD: "ref: refs/heads/main\n" })
    ws.write(".dev-rover/repos/web.jsonc", JSON.stringify({ vcs: { push_branch: false } }))
    ws.registry("hub")
    const service = ws.service()
    const outcome = await service.preview("p_project", "hub", {
      edits: [{ kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" }],
    })
    const body = responseOf(outcome)
    const root = body.repositories.find((repo) => repo.id === "hub")!
    assert.equal(root.kind, "root")
    assert.equal(root.files.hub, null)
    assert.equal(root.files.repo, ".dev-rover/repo.jsonc")
    assert.equal(root.targetBranch.effective, "trunk")
    assert.equal(root.targetBranch.source, ".dev-rover/repo.jsonc")
    const web = body.repositories.find((repo) => repo.id === "web")!
    assert.equal(web.targetBranch.effective, "main")
    assert.equal(existsSync(path.join(ws.projectDir, ".dev-rover", "repo.jsonc")), false, "preview never writes")
  })

  it("shows a broken child's hub issue without hiding other repositories", async () => {
    const ws = workspace("hub")
    ws.write(".dev-rover/config.jsonc", JSON.stringify(minimal))
    ws.git("repos/alpha", { HEAD: "ref: refs/heads/main\n" })
    ws.write(".dev-rover/repos/alpha.jsonc", JSON.stringify({ bogus: true }))
    ws.git("repos/beta", { HEAD: "ref: refs/heads/main\n" })
    ws.registry("hub")
    const body = responseOf(await ws.service().list("p_project"))
    const alpha = body.repositories.find((repo) => repo.id === "alpha")!
    const beta = body.repositories.find((repo) => repo.id === "beta")!
    assert.equal(alpha.valid, false)
    assert.equal(alpha.problems[0]?.path, "bogus")
    assert.equal(alpha.problems[0]?.layer, "hub")
    assert.equal(alpha.problems[0]?.editable, true)
    assert.equal(beta.valid, true)
  })
})
