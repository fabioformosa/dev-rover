import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, it } from "node:test"
import { applyDirectionsChange, directionsOpening, directionsDisplayPath, DirectionsError, groupDirectionsFile, isValidDirectionsGroup, listDirections, loadDirections, projectDirectionsFile, renderDirectionsListing, repositoryDirectionsFile, resolveDirectionsTarget, validateDirectionsContent, type DirectionsRepository } from "../../src/directions/index.ts"
import type { GateAction, GatePort } from "../../src/engine/types.ts"
import { tempDir } from "../support/temp.ts"

function fixture() {
  const root = tempDir("dev-rover-directions-")
  const projectDir = path.join(root, "project")
  mkdirSync(path.join(projectDir, ".dev-rover"), { recursive: true })
  const repo = (name: string, config?: { directions_group?: unknown }): DirectionsRepository => {
    const dir = path.join(projectDir, name)
    mkdirSync(path.join(dir, ".dev-rover"), { recursive: true })
    return { name, path: dir, ...(config !== undefined ? { config } : {}) }
  }
  const write = (file: string, content: string) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, content, "utf8")
    return file
  }
  return { root, projectDir, repo, write }
}

function gate(answer = true) {
  const calls: Array<{ action: GateAction; summary: string }> = []
  const port: GatePort = {
    async approve(input) {
      calls.push({ action: input.action, summary: input.summary })
      return answer
    },
  }
  return { port, calls }
}

describe("directions — paths and configuration names", () => {
  it("derives the exact project, group and repository paths", () => {
    const ws = fixture()
    const a = ws.repo("svc-a")
    assert.equal(projectDirectionsFile(ws.projectDir), path.join(ws.projectDir, ".dev-rover", "directions.md"))
    assert.equal(groupDirectionsFile(ws.projectDir, "backend"), path.join(ws.projectDir, ".dev-rover", "directions", "groups", "backend.md"))
    assert.equal(repositoryDirectionsFile(a.path), path.join(a.path, ".dev-rover", "directions.md"))
    assert.deepEqual(resolveDirectionsTarget(ws.projectDir, [a], "project"), { scope: "project", target: "project", path: projectDirectionsFile(ws.projectDir) })
    assert.deepEqual(resolveDirectionsTarget(ws.projectDir, [a], "group", "backend"), { scope: "group", target: "backend", path: groupDirectionsFile(ws.projectDir, "backend") })
    assert.deepEqual(resolveDirectionsTarget(ws.projectDir, [a], "repository", "svc-a"), { scope: "repository", target: "svc-a", path: repositoryDirectionsFile(a.path) })
  })

  it("validates group names as safe lowercase identifiers and never builds a path outside the groups directory", () => {
    for (const good of ["backend", "team-1", "team_2", "0front"]) assert.equal(isValidDirectionsGroup(good), true, good)
    for (const bad of ["Backend", "back.end", "../escape", "a/b", "a\\b", "-bad", "bad name", "", null, 1]) {
      assert.equal(isValidDirectionsGroup(bad), false, String(bad))
      assert.throws(() => groupDirectionsFile("/project", bad as string), DirectionsError)
    }
    assert.throws(() => resolveDirectionsTarget("/project", [], "group", "../escape"), /invalid directions group/)
  })

  it("rejects an unknown repository target and names the discovered ones", () => {
    const ws = fixture()
    const a = ws.repo("svc-a")
    assert.throws(() => resolveDirectionsTarget(ws.projectDir, [a], "repository", "missing"), (error: unknown) => {
      assert.ok(error instanceof DirectionsError)
      assert.match(error.message, /unknown repository "missing"/)
      assert.match(error.message, /svc-a/)
      return true
    })
  })
})

describe("directions — loader", () => {
  it("returns project, distinct groups in first-appearance order and repositories in work-item order with provenance", () => {
    const ws = fixture()
    const project = ws.write(projectDirectionsFile(ws.projectDir), "- Project rule\n")
    const groupFile = ws.write(groupDirectionsFile(ws.projectDir, "backend"), "- Backend rule\n")
    const a = ws.repo("svc-a", { directions_group: "backend" })
    const b = ws.repo("svc-b")
    const c = ws.repo("svc-c", { directions_group: "backend" })
    const fileA = ws.write(repositoryDirectionsFile(a.path), "- Service A rule\n")
    const fileB = ws.write(repositoryDirectionsFile(b.path), "- Service B rule\n")
    const fileC = ws.write(repositoryDirectionsFile(c.path), "- Service C rule\n")

    const bundle = loadDirections({ projectDir: ws.projectDir, repositories: [a, b, c], targets: ["svc-c", "svc-b", "svc-a"] })

    assert.deepEqual(bundle.entries.map((entry) => ({ scope: entry.scope, target: entry.target, path: entry.path, content: entry.content })), [
      { scope: "project", target: "project", path: project, content: "- Project rule\n" },
      { scope: "group", target: "backend", path: groupFile, content: "- Backend rule\n" },
      { scope: "repository", target: "svc-c", path: fileC, content: "- Service C rule\n" },
      { scope: "repository", target: "svc-b", path: fileB, content: "- Service B rule\n" },
      { scope: "repository", target: "svc-a", path: fileA, content: "- Service A rule\n" },
    ])
    assert.equal(bundle.entries.filter((entry) => entry.scope === "group").length, 1, "a shared group is loaded once")
  })

  it("skips absent optional project and repository files while keeping the precedence instruction", () => {
    const ws = fixture()
    const a = ws.repo("svc-a")
    const bundle = loadDirections({ projectDir: ws.projectDir, repositories: [a], targets: ["svc-a"] })
    assert.deepEqual(bundle.entries, [])
    assert.match(bundle.precedence, /project → group → repository/)
    assert.match(bundle.precedence, /specialize/)
    assert.match(bundle.precedence, /never weaken/)
    assert.match(bundle.precedence, /contradict.*stop and ask the human/i)
  })

  it("loads the group only from an explicit declaration, never from repository names or folders", () => {
    const ws = fixture()
    const backend = ws.repo("backend")
    ws.write(groupDirectionsFile(ws.projectDir, "backend"), "- Group rule\n")
    ws.write(repositoryDirectionsFile(backend.path), "- Repository rule\n")

    const bundle = loadDirections({ projectDir: ws.projectDir, repositories: [backend], targets: ["backend"] })
    assert.deepEqual(bundle.entries.map((entry) => entry.scope), ["repository"])
  })

  it("rejects an unknown repository in the work item's list with a clear error", () => {
    const ws = fixture()
    const a = ws.repo("svc-a")
    assert.throws(() => loadDirections({ projectDir: ws.projectDir, repositories: [a], targets: ["ghost"] }), /unknown repository "ghost".*discovered repositories are svc-a/)
  })

  it("rejects an invalid group declaration naming the repository and expected path shape", () => {
    const ws = fixture()
    const a = ws.repo("svc-a", { directions_group: "../escape" })
    assert.throws(() => loadDirections({ projectDir: ws.projectDir, repositories: [a], targets: ["svc-a"] }), (error: unknown) => {
      assert.ok(error instanceof DirectionsError)
      assert.match(error.message, /repository "svc-a" declares invalid directions_group/)
      assert.match(error.message, /\.dev-rover\/directions\/groups\/<group>\.md/)
      return true
    })
  })

  it("rejects a declared group whose file is missing, naming the repository, group and expected file", () => {
    const ws = fixture()
    const a = ws.repo("svc-a", { directions_group: "backend" })
    const expected = groupDirectionsFile(ws.projectDir, "backend")
    assert.throws(() => loadDirections({ projectDir: ws.projectDir, repositories: [a], targets: ["svc-a"] }), (error: unknown) => {
      assert.ok(error instanceof DirectionsError)
      assert.ok(error.message.includes("svc-a"))
      assert.ok(error.message.includes("backend"))
      assert.ok(error.message.includes(expected))
      return true
    })
  })

  it("loads a project that is also a repository once, without duplicating the project directions", () => {
    const ws = fixture()
    const root = ws.write(projectDirectionsFile(ws.projectDir), "- Project rule\n")
    const projectRepo: DirectionsRepository = { name: "project", path: ws.projectDir, root: true, names: ["project", "."] }
    const bundle = loadDirections({ projectDir: ws.projectDir, repositories: [projectRepo], targets: ["."] })
    assert.deepEqual(bundle.entries, [{ scope: "project", target: "project", path: root, content: "- Project rule\n" }])
  })
})

describe("directions — listing and presentation", () => {
  it("lists all existing directions grouped by level with target, relative path and full content", () => {
    const ws = fixture()
    ws.write(projectDirectionsFile(ws.projectDir), "- Project rule\n- Project second\n")
    ws.write(groupDirectionsFile(ws.projectDir, "backend"), "- Backend rule\n")
    const a = ws.repo("svc-a")
    const b = ws.repo("svc-b")
    ws.write(repositoryDirectionsFile(a.path), "- Service A rule\n")
    ws.write(repositoryDirectionsFile(b.path), "- Service B rule\n")

    const entries = listDirections(ws.projectDir, [b, a])
    assert.deepEqual(entries.map((entry) => [entry.scope, entry.target]), [
      ["project", "project"], ["group", "backend"], ["repository", "svc-a"], ["repository", "svc-b"],
    ])
    const listing = renderDirectionsListing(entries, ws.projectDir)
    assert.match(listing, /### Project/)
    assert.match(listing, /### Group/)
    assert.match(listing, /### Repository/)
    assert.match(listing, /- \*\*project\*\* · `\.dev-rover\/directions\.md`/)
    assert.match(listing, /Project second/)
    assert.match(listing, /- \*\*backend\*\* · `\.dev-rover\/directions\/groups\/backend\.md`/)
    assert.match(listing, /Backend rule/)
    assert.match(listing, /- \*\*svc-a\*\* · `svc-a\/\.dev-rover\/directions\.md`/)
    assert.match(listing, /Service B rule/)

    const opening = directionsOpening(entries, ws.projectDir)
    assert.match(opening, /Directions are persistent Markdown guidance/)
    assert.match(opening, /create new directions/)
    assert.match(opening, /ask questions about existing directions/)
    assert.match(opening, /rewrite an existing directions file/)
    assert.match(opening, /delete an existing directions file/)
  })

  it("says when no directions exist yet", () => {
    const ws = fixture()
    const opening = directionsOpening([], ws.projectDir)
    assert.match(opening, /No directions exist yet\./)
    assert.match(opening, /create new directions/)
    assert.equal(directionsDisplayPath(path.join(ws.root, "elsewhere.md"), ws.projectDir), path.join(ws.root, "elsewhere.md"))
  })
})

describe("directions — path safety", () => {
  const linkFile = (target: string, link: string) => {
    mkdirSync(path.dirname(link), { recursive: true })
    symlinkSync(target, link, "file")
  }
  const linkDir = (target: string, link: string) => {
    mkdirSync(path.dirname(link), { recursive: true })
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir")
  }

  it("refuses to list, load, write or delete a directions file symlinked outside the project or repository root", async () => {
    const ws = fixture()
    const outside = tempDir("dev-rover-directions-outside-")
    const externalProjectFile = ws.write(path.join(outside, "project", "directions.md"), "- External project rule\n")
    const projectLink = projectDirectionsFile(ws.projectDir)
    linkFile(externalProjectFile, projectLink)
    const projectGate = gate()

    assert.throws(() => listDirections(ws.projectDir, []), (error: unknown) => {
      assert.ok(error instanceof DirectionsError)
      assert.match(error.message, /resolves outside/)
      return true
    })
    assert.throws(() => loadDirections({ projectDir: ws.projectDir, repositories: [], targets: [] }), /resolves outside/)
    await assert.rejects(
      applyDirectionsChange({ projectDir: ws.projectDir, repositories: [], gate: projectGate.port }, { action: "write", scope: "project", content: "- Written\n" }),
      /resolves outside/,
    )
    await assert.rejects(
      applyDirectionsChange({ projectDir: ws.projectDir, repositories: [], gate: projectGate.port }, { action: "delete", scope: "project" }),
      /resolves outside/,
    )
    assert.equal(projectGate.calls.length, 0, "an escaping path is refused before any gate")
    assert.equal(readFileSync(externalProjectFile, "utf8"), "- External project rule\n", "the external project file is untouched")

    const repoWs = fixture()
    const repo = repoWs.repo("svc-a")
    const externalRepoFile = repoWs.write(path.join(outside, "repository", "directions.md"), "- External repository rule\n")
    linkFile(externalRepoFile, repositoryDirectionsFile(repo.path))
    const repoGate = gate()

    assert.throws(() => listDirections(repoWs.projectDir, [repo]), /resolves outside/)
    assert.throws(() => loadDirections({ projectDir: repoWs.projectDir, repositories: [repo], targets: ["svc-a"] }), /resolves outside/)
    await assert.rejects(
      applyDirectionsChange({ projectDir: repoWs.projectDir, repositories: [repo], gate: repoGate.port }, { action: "write", scope: "repository", target: "svc-a", content: "- Written\n" }),
      /resolves outside/,
    )
    await assert.rejects(
      applyDirectionsChange({ projectDir: repoWs.projectDir, repositories: [repo], gate: repoGate.port }, { action: "delete", scope: "repository", target: "svc-a" }),
      /resolves outside/,
    )
    assert.equal(repoGate.calls.length, 0)
    assert.equal(readFileSync(externalRepoFile, "utf8"), "- External repository rule\n", "the external repository file is untouched")
  })

  it("refuses to follow a symlinked directory outside the project root for project, group and declared-group directions", async () => {
    const ws = fixture()
    const outside = tempDir("dev-rover-directions-outside-")
    const externalProjectFile = ws.write(path.join(outside, "directions.md"), "- External project rule\n")
    const roverDir = path.join(ws.projectDir, ".dev-rover")
    rmSync(roverDir, { recursive: true, force: true })
    linkDir(outside, roverDir)
    const g = gate()

    assert.throws(() => listDirections(ws.projectDir, []), /resolves outside/)
    assert.throws(() => loadDirections({ projectDir: ws.projectDir, repositories: [], targets: [] }), /resolves outside/)
    await assert.rejects(
      applyDirectionsChange({ projectDir: ws.projectDir, repositories: [], gate: g.port }, { action: "write", scope: "project", content: "- Written\n" }),
      /resolves outside/,
    )
    await assert.rejects(
      applyDirectionsChange({ projectDir: ws.projectDir, repositories: [], gate: g.port }, { action: "delete", scope: "project" }),
      /resolves outside/,
    )
    assert.equal(g.calls.length, 0)
    assert.equal(readFileSync(externalProjectFile, "utf8"), "- External project rule\n", "the external project file is untouched")

    // A declared group whose file lives behind a symlinked groups directory is refused with the repository and expected path.
    const groupWs = fixture()
    const groupOutside = tempDir("dev-rover-directions-groups-outside-")
    const groupExternal = groupWs.write(path.join(groupOutside, "backend.md"), "- External group rule\n")
    groupWs.write(projectDirectionsFile(groupWs.projectDir), "- Safe project rule\n")
    const repo = groupWs.repo("svc-a", { directions_group: "backend" })
    const groupsDir = path.join(groupWs.projectDir, ".dev-rover", "directions", "groups")
    mkdirSync(path.dirname(groupsDir), { recursive: true })
    linkDir(groupOutside, groupsDir)
    const groupGate = gate()

    assert.throws(() => listDirections(groupWs.projectDir, [repo]), (error: unknown) => {
      assert.ok(error instanceof DirectionsError)
      assert.match(error.message, /resolves outside/)
      return true
    })
    assert.throws(() => loadDirections({ projectDir: groupWs.projectDir, repositories: [repo], targets: ["svc-a"] }), (error: unknown) => {
      assert.ok(error instanceof DirectionsError)
      assert.match(error.message, /svc-a/)
      assert.match(error.message, /backend/)
      assert.ok(error.message.includes(groupDirectionsFile(groupWs.projectDir, "backend")))
      return true
    })
    await assert.rejects(
      applyDirectionsChange({ projectDir: groupWs.projectDir, repositories: [repo], gate: groupGate.port }, { action: "write", scope: "group", target: "backend", content: "- Written\n" }),
      /resolves outside/,
    )
    await assert.rejects(
      applyDirectionsChange({ projectDir: groupWs.projectDir, repositories: [repo], gate: groupGate.port }, { action: "delete", scope: "group", target: "backend" }),
      /resolves outside/,
    )
    assert.equal(groupGate.calls.length, 0)
    assert.equal(readFileSync(groupExternal, "utf8"), "- External group rule\n", "the external group file is untouched")
  })

  const symbolicLinkRefusal = (error: unknown) => {
    assert.ok(error instanceof DirectionsError)
    assert.match(error.message, /symbolic link/i)
    return true
  }

  it("refuses to list, load, write or delete an in-root directions file that is a symbolic link", async () => {
    const ws = fixture()
    const projectUnrelated = ws.write(path.join(ws.projectDir, "README.md"), "- Unrelated project file\n")
    linkFile(projectUnrelated, projectDirectionsFile(ws.projectDir))
    const projectGate = gate()

    assert.throws(() => listDirections(ws.projectDir, []), symbolicLinkRefusal)
    assert.throws(() => loadDirections({ projectDir: ws.projectDir, repositories: [], targets: [] }), symbolicLinkRefusal)
    await assert.rejects(
      applyDirectionsChange({ projectDir: ws.projectDir, repositories: [], gate: projectGate.port }, { action: "write", scope: "project", content: "- Written\n" }),
      symbolicLinkRefusal,
    )
    await assert.rejects(
      applyDirectionsChange({ projectDir: ws.projectDir, repositories: [], gate: projectGate.port }, { action: "delete", scope: "project" }),
      symbolicLinkRefusal,
    )
    assert.equal(projectGate.calls.length, 0, "an in-root symlink is refused before any gate")
    assert.equal(readFileSync(projectUnrelated, "utf8"), "- Unrelated project file\n", "the project link target is untouched")

    const repoWs = fixture()
    const repo = repoWs.repo("svc-a")
    const repoUnrelated = repoWs.write(path.join(repo.path, "README.md"), "- Unrelated repository file\n")
    linkFile(repoUnrelated, repositoryDirectionsFile(repo.path))
    const repoGate = gate()

    assert.throws(() => listDirections(repoWs.projectDir, [repo]), symbolicLinkRefusal)
    assert.throws(() => loadDirections({ projectDir: repoWs.projectDir, repositories: [repo], targets: ["svc-a"] }), symbolicLinkRefusal)
    await assert.rejects(
      applyDirectionsChange({ projectDir: repoWs.projectDir, repositories: [repo], gate: repoGate.port }, { action: "write", scope: "repository", target: "svc-a", content: "- Written\n" }),
      symbolicLinkRefusal,
    )
    await assert.rejects(
      applyDirectionsChange({ projectDir: repoWs.projectDir, repositories: [repo], gate: repoGate.port }, { action: "delete", scope: "repository", target: "svc-a" }),
      symbolicLinkRefusal,
    )
    assert.equal(repoGate.calls.length, 0)
    assert.equal(readFileSync(repoUnrelated, "utf8"), "- Unrelated repository file\n", "the repository link target is untouched")
  })

  it("refuses to list, load, write or delete directions behind an in-root symlinked directory", async () => {
    const ws = fixture()
    const realConfig = path.join(ws.projectDir, "real-config")
    const realProjectFile = ws.write(path.join(realConfig, "directions.md"), "- Real project rule\n")
    const roverDir = path.join(ws.projectDir, ".dev-rover")
    rmSync(roverDir, { recursive: true, force: true })
    linkDir(realConfig, roverDir)
    const projectGate = gate()

    assert.throws(() => listDirections(ws.projectDir, []), symbolicLinkRefusal)
    assert.throws(() => loadDirections({ projectDir: ws.projectDir, repositories: [], targets: [] }), symbolicLinkRefusal)
    await assert.rejects(
      applyDirectionsChange({ projectDir: ws.projectDir, repositories: [], gate: projectGate.port }, { action: "write", scope: "project", content: "- Written\n" }),
      symbolicLinkRefusal,
    )
    await assert.rejects(
      applyDirectionsChange({ projectDir: ws.projectDir, repositories: [], gate: projectGate.port }, { action: "delete", scope: "project" }),
      symbolicLinkRefusal,
    )
    assert.equal(projectGate.calls.length, 0)
    assert.equal(readFileSync(realProjectFile, "utf8"), "- Real project rule\n", "the file behind the project symlink is untouched")

    const groupWs = fixture()
    const groupReal = path.join(groupWs.projectDir, "real-groups")
    const realGroupFile = groupWs.write(path.join(groupReal, "backend.md"), "- Real group rule\n")
    const groupRepo = groupWs.repo("svc-a", { directions_group: "backend" })
    const groupsDir = path.join(groupWs.projectDir, ".dev-rover", "directions", "groups")
    mkdirSync(path.dirname(groupsDir), { recursive: true })
    linkDir(groupReal, groupsDir)
    const groupGate = gate()

    assert.throws(() => listDirections(groupWs.projectDir, [groupRepo]), symbolicLinkRefusal)
    assert.throws(() => loadDirections({ projectDir: groupWs.projectDir, repositories: [groupRepo], targets: ["svc-a"] }), symbolicLinkRefusal)
    await assert.rejects(
      applyDirectionsChange({ projectDir: groupWs.projectDir, repositories: [groupRepo], gate: groupGate.port }, { action: "write", scope: "group", target: "backend", content: "- Written\n" }),
      symbolicLinkRefusal,
    )
    await assert.rejects(
      applyDirectionsChange({ projectDir: groupWs.projectDir, repositories: [groupRepo], gate: groupGate.port }, { action: "delete", scope: "group", target: "backend" }),
      symbolicLinkRefusal,
    )
    assert.equal(groupGate.calls.length, 0)
    assert.equal(readFileSync(realGroupFile, "utf8"), "- Real group rule\n", "the file behind the group symlink is untouched")

    const repoWs = fixture()
    const repo = repoWs.repo("svc-a")
    const realRepoConfig = path.join(repo.path, "real-config")
    const realRepoFile = repoWs.write(path.join(realRepoConfig, "directions.md"), "- Real repository rule\n")
    rmSync(path.join(repo.path, ".dev-rover"), { recursive: true, force: true })
    linkDir(realRepoConfig, path.join(repo.path, ".dev-rover"))
    const repoGate = gate()

    assert.throws(() => listDirections(repoWs.projectDir, [repo]), symbolicLinkRefusal)
    assert.throws(() => loadDirections({ projectDir: repoWs.projectDir, repositories: [repo], targets: ["svc-a"] }), symbolicLinkRefusal)
    await assert.rejects(
      applyDirectionsChange({ projectDir: repoWs.projectDir, repositories: [repo], gate: repoGate.port }, { action: "write", scope: "repository", target: "svc-a", content: "- Written\n" }),
      symbolicLinkRefusal,
    )
    await assert.rejects(
      applyDirectionsChange({ projectDir: repoWs.projectDir, repositories: [repo], gate: repoGate.port }, { action: "delete", scope: "repository", target: "svc-a" }),
      symbolicLinkRefusal,
    )
    assert.equal(repoGate.calls.length, 0)
    assert.equal(readFileSync(realRepoFile, "utf8"), "- Real repository rule\n", "the file behind the repository symlink is untouched")
  })

  it("refuses a target replaced by a symbolic link while waiting for approval", async () => {
    const ws = fixture()
    const unrelated = ws.write(path.join(ws.projectDir, "README.md"), "- Unrelated\n")
    const link = projectDirectionsFile(ws.projectDir)
    let calls = 0
    const writeGate: GatePort = {
      async approve() {
        calls++
        mkdirSync(path.dirname(link), { recursive: true })
        symlinkSync(unrelated, link, "file")
        return true
      },
    }
    await assert.rejects(
      applyDirectionsChange({ projectDir: ws.projectDir, repositories: [], gate: writeGate }, { action: "write", scope: "project", content: "- Written\n" }),
      symbolicLinkRefusal,
    )
    assert.equal(calls, 1)
    assert.equal(readFileSync(unrelated, "utf8"), "- Unrelated\n", "the write never follows the swapped symlink")

    const deleteWs = fixture()
    const deleteUnrelated = deleteWs.write(path.join(deleteWs.projectDir, "README.md"), "- Keep me\n")
    const existing = deleteWs.write(projectDirectionsFile(deleteWs.projectDir), "- Existing\n")
    let deleteCalls = 0
    const deleteGate: GatePort = {
      async approve() {
        deleteCalls++
        rmSync(existing)
        symlinkSync(deleteUnrelated, existing, "file")
        return true
      },
    }
    await assert.rejects(
      applyDirectionsChange({ projectDir: deleteWs.projectDir, repositories: [], gate: deleteGate }, { action: "delete", scope: "project" }),
      symbolicLinkRefusal,
    )
    assert.equal(deleteCalls, 1)
    assert.equal(readFileSync(deleteUnrelated, "utf8"), "- Keep me\n", "the delete never follows the swapped symlink")
  })
})

describe("directions — content validation and approved writes", () => {
  it("rejects empty, whitespace-only and non-bullet-list content", () => {
    for (const bad of ["", "  \n\t\n", "plain paragraph", "# Heading\n\n- bullet", "- "]) {
      assert.throws(() => validateDirectionsContent(bad), DirectionsError, JSON.stringify(bad))
    }
    assert.equal(validateDirectionsContent("- One\n- Two\n"), "- One\n- Two\n")
  })

  it("writes the exact project directions only after approval, showing path and content at the gate", async () => {
    const ws = fixture()
    const unrelated = ws.write(path.join(ws.projectDir, "README.md"), "unchanged")
    const g = gate()
    const content = "- Prefer small modules\n- Always run tests\n"
    const outcome = await applyDirectionsChange(
      { projectDir: ws.projectDir, repositories: [], gate: g.port },
      { action: "write", scope: "project", content },
    )
    const file = projectDirectionsFile(ws.projectDir)
    assert.deepEqual(outcome, { status: "written", scope: "project", target: "project", path: file })
    assert.equal(readFileSync(file, "utf8"), content)
    assert.equal(readFileSync(unrelated, "utf8"), "unchanged")
    assert.deepEqual(g.calls.map((call) => call.action), ["directions"])
    assert.ok(g.calls[0]!.summary.includes(file))
    assert.ok(g.calls[0]!.summary.includes(content))
  })

  it("writes group and repository directions at their exact paths, creating a new group file", async () => {
    const ws = fixture()
    const a = ws.repo("svc-a")
    const g = gate()
    await applyDirectionsChange(
      { projectDir: ws.projectDir, repositories: [a], gate: g.port },
      { action: "write", scope: "group", target: "new-team", content: "- Group direction\n" },
    )
    await applyDirectionsChange(
      { projectDir: ws.projectDir, repositories: [a], gate: g.port },
      { action: "write", scope: "repository", target: "svc-a", content: "- Repo direction\n" },
    )
    assert.equal(readFileSync(groupDirectionsFile(ws.projectDir, "new-team"), "utf8"), "- Group direction\n")
    assert.equal(readFileSync(repositoryDirectionsFile(a.path), "utf8"), "- Repo direction\n")
    assert.ok(g.calls[1]!.summary.includes(repositoryDirectionsFile(a.path)))
    assert.ok(g.calls[1]!.summary.includes("- Repo direction\n"))
  })

  it("rewrites only the targeted file through review", async () => {
    const ws = fixture()
    const projectFile = ws.write(projectDirectionsFile(ws.projectDir), "- Old project\n")
    const a = ws.repo("svc-a")
    const repoFile = ws.write(repositoryDirectionsFile(a.path), "- Old repo\n")
    const g = gate()
    await applyDirectionsChange(
      { projectDir: ws.projectDir, repositories: [a], gate: g.port },
      { action: "write", scope: "project", content: "- New project\n" },
    )
    assert.equal(readFileSync(projectFile, "utf8"), "- New project\n")
    assert.equal(readFileSync(repoFile, "utf8"), "- Old repo\n")
  })

  it("leaves the filesystem unchanged when the gate declines or a target is invalid", async () => {
    const ws = fixture()
    const declined = gate(false)
    const outcome = await applyDirectionsChange(
      { projectDir: ws.projectDir, repositories: [], gate: declined.port },
      { action: "write", scope: "project", content: "- Not written\n" },
    )
    assert.equal(outcome.status, "not-approved")
    assert.equal(existsSync(projectDirectionsFile(ws.projectDir)), false)
    assert.equal(declined.calls.length, 1)

    const invalidGate = gate()
    await assert.rejects(
      applyDirectionsChange(
        { projectDir: ws.projectDir, repositories: [], gate: invalidGate.port },
        { action: "write", scope: "group", target: "../outside", content: "- Escape\n" },
      ),
      /invalid directions group/,
    )
    assert.equal(invalidGate.calls.length, 0, "invalid paths are rejected before any gate")
    assert.equal(existsSync(path.join(ws.projectDir, ".dev-rover", "directions", "groups")), false)
  })

  it("deletes only the targeted file after confirmation", async () => {
    const ws = fixture()
    const projectFile = ws.write(projectDirectionsFile(ws.projectDir), "- Project\n")
    const a = ws.repo("svc-a")
    const repoFile = ws.write(repositoryDirectionsFile(a.path), "- Repo\n")
    const g = gate()
    const outcome = await applyDirectionsChange(
      { projectDir: ws.projectDir, repositories: [a], gate: g.port },
      { action: "delete", scope: "repository", target: "svc-a" },
    )
    assert.deepEqual(outcome, { status: "deleted", scope: "repository", target: "svc-a", path: repoFile })
    assert.equal(existsSync(repoFile), false)
    assert.equal(readFileSync(projectFile, "utf8"), "- Project\n")
    assert.ok(g.calls[0]!.summary.includes(repoFile))
  })

  it("refuses to delete a group file while any discovered repository still declares it, listing the repositories", async () => {
    const ws = fixture()
    const groupFile = ws.write(groupDirectionsFile(ws.projectDir, "backend"), "- Backend\n")
    const a = ws.repo("svc-a", { directions_group: "backend" })
    const b = ws.repo("svc-b", { directions_group: "backend" })
    const c = ws.repo("svc-c")
    const g = gate()

    await assert.rejects(
      applyDirectionsChange(
        { projectDir: ws.projectDir, repositories: [a, b, c], gate: g.port },
        { action: "delete", scope: "group", target: "backend" },
      ),
      (error: unknown) => {
        assert.ok(error instanceof DirectionsError)
        assert.match(error.message, /svc-a/)
        assert.match(error.message, /svc-b/)
        assert.match(error.message, /directions_group/)
        return true
      },
    )
    assert.equal(g.calls.length, 0)
    assert.equal(existsSync(groupFile), true)

    // Once no discovered repository declares the group, the confirmed deletion removes only that file.
    const clean = ws.repo("svc-a")
    const outcome = await applyDirectionsChange(
      { projectDir: ws.projectDir, repositories: [clean], gate: g.port },
      { action: "delete", scope: "group", target: "backend" },
    )
    assert.equal(outcome.status, "deleted")
    assert.equal(existsSync(groupFile), false)
    assert.equal(existsSync(path.dirname(groupFile)), true)
  })

  it("refuses to delete a missing file and leaves a declined deletion untouched", async () => {
    const ws = fixture()
    const g = gate()
    await assert.rejects(
      applyDirectionsChange({ projectDir: ws.projectDir, repositories: [], gate: g.port }, { action: "delete", scope: "project" }),
      /no directions file exists/,
    )
    assert.equal(g.calls.length, 0)

    const file = ws.write(projectDirectionsFile(ws.projectDir), "- Keep\n")
    const declined = gate(false)
    const outcome = await applyDirectionsChange(
      { projectDir: ws.projectDir, repositories: [], gate: declined.port },
      { action: "delete", scope: "project" },
    )
    assert.equal(outcome.status, "not-approved")
    assert.equal(readFileSync(file, "utf8"), "- Keep\n")
  })
})
