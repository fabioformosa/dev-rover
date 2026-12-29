import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { RepositoriesService, type RepositoriesOutcome, type RepositoriesPreviewOutcome } from "../../src/application/repositories-service.ts"
import { RepositoriesResponseSchema, type RepositoriesResponse, type Repository } from "../../src/ui/contracts/index.ts"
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
  it("lists the root repository with detected branch, replace-mode checks with per-check sources, hook, overrides and owning files", async () => {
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
    assert.equal(repo.checksMode, "replace")
    assert.deepEqual(repo.checks.map((check) => [check.id, check.run, check.detected, check.configured, check.overridden, check.source]), [
      ["test", "vitest", true, true, true, ".dev-rover/repo.jsonc"],
    ])
    assert.equal(repo.worktree.effective.run, "npm install")
    assert.deepEqual(repo.worktree.effective.watch, ["package.json"])
    assert.equal(repo.worktree.effective.timeout, "10m")
    assert.equal(repo.worktree.owningFile, ".dev-rover/repo.jsonc")
    assert.equal(repo.worktree.source, ".dev-rover/repo.jsonc")
    assert.equal(repo.worktree.run.provenance.at(-1)?.layer, "repo")
    assert.deepEqual(repo.overrides.map((entry) => [entry.layer, entry.path]), [
      ["repo", "checks"],
      ["repo", "vcs.main_branch"],
      ["repo", "worktree.run"],
      ["repo", "worktree.watch"],
      ["repo", "worktree.timeout"],
    ])
    assert.equal(repo.overrides.some((entry) => ["vcs", "vcs.merge", "worktree", "forge", "ci", "release"].includes(entry.path)), false)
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
    assert.equal(repo.checksMode, "replace")
    assert.equal(repo.checksCleared, true)
    assert.deepEqual(repo.detectedChecks.map((check) => check.id), ["test"])
  })

  it("reports replace and merge modes with their effective checks and sources on read and preview", async () => {
    const ws = workspace("hub")
    ws.write(".dev-rover/config.jsonc", JSON.stringify({ ...minimal, repos: { discovery: { roots: ["repos"] } } }))
    ws.git("repos/web", { HEAD: "ref: refs/heads/main\n" })
    ws.write("repos/web/package.json", { scripts: { lint: "eslint .", test: "node --test" } })
    ws.write(".dev-rover/repos/web.jsonc", JSON.stringify({ checks: [{ id: "test", run: "hub-test" }, { id: "e2e", run: "npm run e2e" }] }))
    ws.write("repos/web/.dev-rover/repo.jsonc", JSON.stringify({ checks: [{ id: "lint", run: "repo-lint" }, { id: "typecheck", run: "tsc --noEmit" }] }))
    ws.registry("hub")
    const service = ws.service()

    const replaced = responseOf(await service.list("p_project", "web")).repositories.find((repo) => repo.id === "web")!
    assert.equal(replaced.checksMode, "replace")
    assert.deepEqual(replaced.checks.map((check) => [check.id, check.run, check.source, check.layer]), [
      ["lint", "repo-lint", "repos/web/.dev-rover/repo.jsonc", "repo"],
      ["typecheck", "tsc --noEmit", "repos/web/.dev-rover/repo.jsonc", "repo"],
    ])

    const mergedPreview = responseOf(await service.preview("p_project", "web", {
      edits: [{ kind: "set", layer: "repo", path: "checks_mode", value: "merge" }],
    })).repositories.find((repo) => repo.id === "web")!
    assert.equal(mergedPreview.checksMode, "merge")
    assert.deepEqual(mergedPreview.checks.map((check) => [check.id, check.run, check.source, check.layer]), [
      ["lint", "repo-lint", "repos/web/.dev-rover/repo.jsonc", "repo"],
      ["test", "hub-test", ".dev-rover/repos/web.jsonc", "hub"],
      ["e2e", "npm run e2e", ".dev-rover/repos/web.jsonc", "hub"],
      ["typecheck", "tsc --noEmit", "repos/web/.dev-rover/repo.jsonc", "repo"],
    ])

    const checkedPreview = responseOf(await service.preview("p_project", "web", {
      edits: [{ kind: "set", layer: "repo", path: "checks", value: [{ id: "checks", run: "npm run check" }] }],
    })).repositories.find((repo) => repo.id === "web")!
    assert.equal(checkedPreview.checksMode, "replace")
    assert.deepEqual(checkedPreview.checks.map((check) => [check.id, check.run, check.source, check.layer]), [
      ["checks", "npm run check", "repos/web/.dev-rover/repo.jsonc", "repo"],
    ])

    const hubRejected = responseOf(await service.preview("p_project", "web", {
      edits: [{ kind: "set", layer: "hub", path: "checks_mode", value: "merge" }],
    })).repositories.find((repo) => repo.id === "web")!
    assert.equal(hubRejected.valid, false)
    assert.ok(hubRejected.problems.some((problem) => problem.path === "checks_mode" && problem.layer === "hub"))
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
    ws.write("repos/web/.dev-rover/repo.jsonc", JSON.stringify({ checks_mode: "merge", checks: [{ id: "lint", run: "repo-lint" }, { id: "e2e", run: "playwright" }] }))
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
    assert.deepEqual(web.overrides.map((entry) => [entry.layer, entry.path]), [
      ["hub", "checks"],
      ["repo", "checks"],
      ["hub", "vcs.push_branch"],
      ["repo", "checks_mode"],
    ])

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

  it("answers prototype-key selectors as unknown repositories in hub and single projects without throwing", async () => {
    for (const kind of ["hub", "single"] as const) {
      const ws = workspace(kind)
      ws.write(".dev-rover/config.jsonc", JSON.stringify(minimal))
      ws.git("repos/alpha", { HEAD: "ref: refs/heads/main\n" })
      ws.registry(kind)
      const service = ws.service()
      for (const selector of ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"]) {
        assert.equal((await service.list("p_project", selector)).kind, "unknown-repository", `${kind}:${selector}`)
        assert.equal((await service.preview("p_project", selector, { edits: [] })).kind, "unknown-repository", `${kind}:${selector}`)
      }
    }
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

  it("keeps previewing when a candidate discovery edit removes the selected repository", async () => {
    const ws = workspace("hub")
    ws.write(".dev-rover/config.jsonc", JSON.stringify({ ...minimal, repos: { discovery: { roots: ["repos"] } } }))
    ws.git("repos/alpha", { HEAD: "ref: refs/heads/main\n" })
    ws.git("repos/beta", { HEAD: "ref: refs/heads/main\n" })
    ws.registry("hub")
    const service = ws.service()
    const outcome = await service.preview("p_project", "alpha", {
      edits: [{ kind: "set", layer: "project", path: "repos.discovery.exclude", value: ["repos/alpha"] }],
    })
    const body = responseOf(outcome)
    assert.deepEqual(body.repositories.map((repo) => repo.id), ["hub", "beta"])
    assert.equal(body.selectedRepository, null)
    assert.equal(body.context.repositoryPending, true)
    assert.equal(body.context.repository, null)
  })

  it("does not let the synthetic root selector shadow a discovered child with the same canonical name", async () => {
    const ws = workspace("hub", "api")
    ws.write(".dev-rover/config.jsonc", JSON.stringify({ ...minimal, repos: { discovery: { roots: ["repos"] } } }))
    ws.git("repos/api", {
      HEAD: "ref: refs/heads/main\n",
      config: '[remote "origin"]\n\turl = https://github.com/acme/api.git\n',
    })
    ws.registry("hub")
    const service = ws.service()

    const listed = responseOf(await service.list("p_project"))
    const root = listed.repositories.find((repo) => repo.kind === "root")!
    const child = listed.repositories.find((repo) => repo.kind === "child")!
    assert.notEqual(root.id, "api")
    assert.equal(child.id, "api")
    assert.equal(child.path, "repos/api")

    const selected = responseOf(await service.list("p_project", "api"))
    assert.equal(selected.selectedRepository, "api")
    assert.deepEqual(selected.context.repository?.name, "api")
    const selectedRepo = selected.repositories.find((repo) => repo.id === "api")!
    assert.equal(selectedRepo.kind, "child")

    const preview = responseOf(await service.preview("p_project", "api", {
      edits: [{ kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" }],
    }))
    const previewChild = preview.repositories.find((repo) => repo.id === "api")!
    const previewRoot = preview.repositories.find((repo) => repo.kind === "root")!
    assert.equal(previewChild.targetBranch.effective, "trunk")
    assert.equal(previewChild.targetBranch.source, "repos/api/.dev-rover/repo.jsonc")
    assert.equal(previewRoot.targetBranch.effective, "main")
  })

  it("resolves the root selector to the root when its id is also a child alternative name", async () => {
    const ws = workspace("hub", "app")
    ws.write(".dev-rover/config.jsonc", JSON.stringify({ ...minimal, repos: { discovery: { roots: ["repos"] } } }))
    ws.git("repos/app", {
      HEAD: "ref: refs/heads/main\n",
      config: '[remote "origin"]\n\turl = https://github.com/acme/web.git\n',
    })
    ws.registry("hub", "app")
    const service = ws.service()

    const listed = responseOf(await service.list("p_project"))
    const root = listed.repositories.find((repo) => repo.kind === "root")!
    const child = listed.repositories.find((repo) => repo.kind === "child")!
    assert.equal(child.id, "web")
    assert.ok(child.names.includes("app"))
    assert.notEqual(root.id, "app")

    const selected = responseOf(await service.list("p_project", root.id))
    assert.equal(selected.selectedRepository, root.id)
    assert.equal(selected.context.repository?.name, root.name)
    assert.equal(selected.repositories.find((repo) => repo.id === selected.selectedRepository)?.kind, "root")

    const preview = responseOf(await service.preview("p_project", root.id, {
      edits: [{ kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" }],
    }))
    const previewRoot = preview.repositories.find((repo) => repo.kind === "root")!
    const previewChild = preview.repositories.find((repo) => repo.kind === "child")!
    assert.equal(previewRoot.targetBranch.effective, "trunk")
    assert.equal(previewRoot.targetBranch.source, ".dev-rover/repo.jsonc")
    assert.equal(previewChild.targetBranch.effective, "main")
  })

  it("resolves the root selector to the root when a child folder name matches the root's generated id", async () => {
    const ws = workspace("hub", "api")
    ws.write(".dev-rover/config.jsonc", JSON.stringify({ ...minimal, repos: { discovery: { roots: ["repos"] } } }))
    ws.git("repos/api-2", {
      HEAD: "ref: refs/heads/main\n",
      config: '[remote "origin"]\n\turl = https://github.com/acme/api.git\n',
    })
    ws.registry("hub", "api")
    const service = ws.service()

    const listed = responseOf(await service.list("p_project"))
    const root = listed.repositories.find((repo) => repo.kind === "root")!
    const child = listed.repositories.find((repo) => repo.kind === "child")!
    assert.equal(child.id, "api")
    assert.ok(child.names.includes("api-2"))
    assert.notEqual(root.id, "api")
    assert.notEqual(root.id, "api-2")

    const selected = responseOf(await service.list("p_project", root.id))
    assert.equal(selected.selectedRepository, root.id)
    assert.equal(selected.repositories.find((repo) => repo.id === selected.selectedRepository)?.kind, "root")

    const preview = responseOf(await service.preview("p_project", root.id, {
      edits: [{ kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" }],
    }))
    const previewRoot = preview.repositories.find((repo) => repo.kind === "root")!
    const previewChild = preview.repositories.find((repo) => repo.kind === "child")!
    assert.equal(previewRoot.targetBranch.effective, "trunk")
    assert.equal(previewRoot.targetBranch.source, ".dev-rover/repo.jsonc")
    assert.equal(previewChild.targetBranch.effective, "main")
  })

  it("rejects a hub-layer merge-mode loosening and a repo loosening a hub pull-request at vcs.merge.mode", async () => {
    const hubLoosening = workspace("hub")
    hubLoosening.write(".dev-rover/config.jsonc", JSON.stringify({ ...minimal, vcs: { merge: { mode: "pull-request" } } }))
    hubLoosening.git("repos/web", { HEAD: "ref: refs/heads/main\n" })
    hubLoosening.registry("hub")
    const hubBody = responseOf(await hubLoosening.service().preview("p_project", "web", {
      edits: [{ kind: "set", layer: "hub", path: "vcs.merge.mode", value: "local-merge" }],
    }))
    const hubWeb = hubBody.repositories.find((repo) => repo.id === "web")!
    assert.equal(hubWeb.valid, false)
    const hubProblem = hubWeb.problems.find((problem) => problem.path === "vcs.merge.mode")
    assert.ok(hubProblem, JSON.stringify(hubWeb.problems))
    assert.equal(hubProblem.source, ".dev-rover/repos/web.jsonc")
    assert.equal(hubProblem.layer, "hub")
    assert.equal(hubProblem.editable, true)

    const repoLoosening = workspace("hub")
    repoLoosening.write(".dev-rover/config.jsonc", JSON.stringify(minimal))
    repoLoosening.git("repos/web", { HEAD: "ref: refs/heads/main\n" })
    repoLoosening.write(".dev-rover/repos/web.jsonc", JSON.stringify({ vcs: { merge: { mode: "pull-request" } } }))
    repoLoosening.registry("hub")
    const repoBody = responseOf(await repoLoosening.service().preview("p_project", "web", {
      edits: [{ kind: "set", layer: "repo", path: "vcs.merge.mode", value: "local-merge" }],
    }))
    const repoWeb = repoBody.repositories.find((repo) => repo.id === "web")!
    assert.equal(repoWeb.valid, false)
    const repoProblem = repoWeb.problems.find((problem) => problem.path === "vcs.merge.mode")
    assert.ok(repoProblem, JSON.stringify(repoWeb.problems))
    assert.equal(repoProblem.source, "repos/web/.dev-rover/repo.jsonc")
    assert.equal(repoProblem.layer, "repo")
  })

  it("rescans candidate discovery depth, skip and exclude changes in memory", async () => {
    const ws = workspace("hub")
    ws.write(".dev-rover/config.jsonc", JSON.stringify({ ...minimal, repos: { discovery: { roots: ["."], depth: 3 } } }))
    ws.git("repos/alpha", { HEAD: "ref: refs/heads/main\n" })
    ws.git("repos/beta", { HEAD: "ref: refs/heads/main\n" })
    ws.registry("hub")
    const service = ws.service()

    const excluded = responseOf(await service.preview("p_project", undefined, {
      edits: [{ kind: "set", layer: "project", path: "repos.discovery.exclude", value: ["repos/alpha"] }],
    }))
    assert.deepEqual(excluded.repositories.map((repo) => repo.id), ["hub", "beta"])

    const skipped = responseOf(await service.preview("p_project", undefined, {
      edits: [{ kind: "set", layer: "project", path: "repos.discovery.skip", value: ["beta"] }],
    }))
    assert.deepEqual(skipped.repositories.map((repo) => repo.id), ["hub", "alpha"])

    const shallow = responseOf(await service.preview("p_project", undefined, {
      edits: [{ kind: "set", layer: "project", path: "repos.discovery.depth", value: 1 }],
    }))
    assert.deepEqual(shallow.repositories.map((repo) => repo.id), ["hub"])
    const deeper = responseOf(await service.preview("p_project", undefined, {
      edits: [{ kind: "set", layer: "project", path: "repos.discovery.depth", value: 2 }],
    }))
    assert.deepEqual(deeper.repositories.map((repo) => repo.id), ["hub", "alpha", "beta"])
  })
})

describe("RepositoriesService redaction", () => {
  it("redacts resolved substitution secrets from checks, hooks, overrides and discovery values while keeping editable placeholders", async () => {
    const ws = workspace("single")
    ws.write(".dev-rover/config.jsonc", JSON.stringify({
      ...minimal,
      repos: {
        discovery: {
          roots: ["."],
          skip: ["{env:DEV_ROVER_DISCOVERY_SECRET}"],
          aliases: { portal: "{env:DEV_ROVER_ALIAS}", hidden: "{env:DEV_ROVER_DISCOVERY_SECRET}" },
        },
      },
    }))
    ws.write(".dev-rover/repo.jsonc", JSON.stringify({
      checks: [{ id: "secret-check", run: "echo {env:DEV_ROVER_SECRET}" }],
      worktree: { run: "install {env:DEV_ROVER_SECRET}", watch: ["{env:DEV_ROVER_SECRET}"], timeout: "10m" },
    }))
    ws.registry("single")
    const service = new RepositoriesService({
      registryPath: ws.registryPath,
      env: {
        ...ws.env,
        DEV_ROVER_SECRET: "super-secret-value",
        DEV_ROVER_ALIAS: "app",
        DEV_ROVER_DISCOVERY_SECRET: "discovery-secret-value",
      },
      home: ws.home,
    })
    const body = responseOf(await service.list("p_project"))
    const serialized = JSON.stringify(body)
    assert.equal(serialized.includes("super-secret-value"), false)
    assert.equal(serialized.includes("discovery-secret-value"), false)
    assert.match(serialized, /\[redacted\]/)
    assert.deepEqual(body.discovery.values.skip, ["[redacted]"])
    assert.equal(body.discovery.values.aliases.hidden, "[redacted]")
    const repo = body.repositories[0]!
    assert.equal(repo.checks[0]?.run, "echo [redacted]")
    assert.equal(repo.worktree.effective.run, "install [redacted]")
    assert.deepEqual(repo.worktree.effective.watch, ["[redacted]"])
    const override = repo.overrides.find((entry) => entry.path === "checks")
    assert.equal(JSON.stringify(override).includes("super-secret-value"), false)
    assert.deepEqual(override?.value, [{ id: "secret-check", run: "echo {env:DEV_ROVER_SECRET}" }])
  })

  it("redacts literal credential fields in hub and repo override values on read and preview", async () => {
    const ws = workspace("hub")
    ws.write(".dev-rover/config.jsonc", JSON.stringify(minimal))
    ws.git("repos/web", { HEAD: "ref: refs/heads/main\n" })
    const secrets = [
      "literal-hub-forge-token",
      "literal-hub-release-token",
      "literal-repo-forge-token",
      "literal-repo-release-token",
    ]
    ws.write(".dev-rover/repos/web.jsonc", JSON.stringify({
      forge: { adapter: "github", options: { token: secrets[0] } },
      release: { params: { token: secrets[1] } },
    }))
    ws.write("repos/web/.dev-rover/repo.jsonc", JSON.stringify({
      forge: { options: { token: secrets[2] } },
      release: { params: { token: secrets[3] } },
    }))
    ws.registry("hub")
    const service = ws.service()

    const body = responseOf(await service.list("p_project", "web"))
    const serialized = JSON.stringify(body)
    for (const secret of secrets) assert.equal(serialized.includes(secret), false, secret)
    const web = body.repositories.find((repo) => repo.id === "web")!
    const overrideOf = (repository: Repository, layer: "hub" | "repo", path: string) => repository.overrides.find((entry) => entry.layer === layer && entry.path === path)
    for (const layer of ["hub", "repo"] as const) {
      assert.equal(overrideOf(web, layer, "forge.options.token")?.value, "[redacted]")
      assert.equal(overrideOf(web, layer, "release.params.token")?.value, "[redacted]")
    }

    const preview = responseOf(await service.preview("p_project", "web", {
      edits: [{ kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" }],
    }))
    const previewSerialized = JSON.stringify(preview)
    for (const secret of secrets) assert.equal(previewSerialized.includes(secret), false, secret)
    const previewWeb = preview.repositories.find((repo) => repo.id === "web")!
    for (const layer of ["hub", "repo"] as const) {
      assert.equal(overrideOf(previewWeb, layer, "forge.options.token")?.value, "[redacted]")
      assert.equal(overrideOf(previewWeb, layer, "release.params.token")?.value, "[redacted]")
    }
  })

  it("redacts embedded credentials from repository origin URLs on reads and previews", async () => {
    const ws = workspace("single", "app")
    const password = "origin-password-secret"
    const querySecret = "origin-query-secret"
    const wsOrigin = `https://oauth2:${password}@github.com/acme/app.git?access_token=${querySecret}&ref=main`
    ws.git("", { HEAD: "ref: refs/heads/main\n", config: `[remote "origin"]\n\turl = ${wsOrigin}\n` })
    ws.write(".dev-rover/config.jsonc", JSON.stringify(minimal))
    ws.registry("single")
    const service = ws.service()

    const body = responseOf(await service.list("p_project"))
    const repo = body.repositories[0]!
    assert.equal(repo.origin, "https://[redacted]@github.com/acme/app.git?access_token=[redacted]&ref=main")
    assert.equal(repo.name, "app")
    const listed = JSON.stringify(body)
    assert.equal(listed.includes(password), false)
    assert.equal(listed.includes(querySecret), false)

    const preview = responseOf(await service.preview("p_project", undefined, {
      edits: [{ kind: "set", layer: "repo", path: "vcs.main_branch", value: "trunk" }],
    }))
    assert.equal(preview.repositories[0]!.origin, "https://[redacted]@github.com/acme/app.git?access_token=[redacted]&ref=main")
    const previewed = JSON.stringify(preview)
    assert.equal(previewed.includes(password), false)
    assert.equal(previewed.includes(querySecret), false)
  })

  it("keeps raw hub-layer check placeholders in overrides while redacting effective checks", async () => {
    const ws = workspace("hub")
    ws.write(".dev-rover/config.jsonc", JSON.stringify(minimal))
    ws.git("repos/web", { HEAD: "ref: refs/heads/main\n" })
    ws.write("repos/web/package.json", { scripts: { lint: "eslint ." } })
    const rawRun = "echo {env:DEV_ROVER_SECRET}"
    ws.write(".dev-rover/repos/web.jsonc", JSON.stringify({ checks: [{ id: "hub-secret", run: rawRun }] }))
    ws.registry("hub")
    const service = new RepositoriesService({
      registryPath: ws.registryPath,
      env: { ...ws.env, DEV_ROVER_SECRET: "super-secret-value" },
      home: ws.home,
    })

    const body = responseOf(await service.list("p_project", "web"))
    assert.equal(JSON.stringify(body).includes("super-secret-value"), false)
    const web = body.repositories.find((repo) => repo.id === "web")!
    assert.deepEqual(web.overrides.find((entry) => entry.layer === "hub" && entry.path === "checks")?.value, [
      { id: "hub-secret", run: rawRun },
    ])
    const effective = web.checks.find((check) => check.id === "hub-secret")
    assert.equal(effective?.run, "echo [redacted]")
    assert.equal(effective?.source, ".dev-rover/repos/web.jsonc")
    assert.equal(effective?.layer, "hub")

    const preview = responseOf(await service.preview("p_project", "web", {
      edits: [{ kind: "set", layer: "hub", path: "checks", value: [{ id: "hub-secret", run: rawRun }, { id: "extra", run: "true" }] }],
    }))
    assert.equal(JSON.stringify(preview).includes("super-secret-value"), false)
    const previewWeb = preview.repositories.find((repo) => repo.id === "web")!
    const hubOverride = previewWeb.overrides.find((entry) => entry.layer === "hub" && entry.path === "checks")
    assert.deepEqual(hubOverride?.value, [{ id: "hub-secret", run: rawRun }, { id: "extra", run: "true" }])
    assert.equal(JSON.stringify(hubOverride).includes("[redacted]"), false)
  })
})
