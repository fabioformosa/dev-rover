import fs from "node:fs"
import path from "node:path"

function fail(message) {
  process.stderr.write(`worktree-setup: ${message}\n`)
  process.exit(1)
}

function samePath(left, right) {
  const normalize = (value) => {
    const resolved = path.resolve(value)
    return process.platform === "win32" ? resolved.toLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}

function canonicalPath(value) {
  try {
    return fs.realpathSync(value)
  } catch {
    return path.resolve(value)
  }
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target)
  } catch (error) {
    if (error && error.code === "ENOENT") return null
    throw error
  }
}

function readInput() {
  let raw
  try {
    raw = fs.readFileSync(0, "utf8")
  } catch (error) {
    fail(`cannot read stdin: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!raw.trim()) {
    fail("stdin is empty; expected a JSON object with event, worktree and mainWorktree")
  }
  let payload
  try {
    payload = JSON.parse(raw)
  } catch (error) {
    fail(`invalid JSON on stdin: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    fail("stdin JSON must be an object with event, worktree and mainWorktree")
  }
  if (payload.event !== "prepare" && payload.event !== "cleanup") {
    fail(`unsupported event "${String(payload.event)}"; expected "prepare" or "cleanup"`)
  }
  if (typeof payload.worktree !== "string" || !path.isAbsolute(payload.worktree)) {
    fail("worktree must be an absolute path")
  }
  if (typeof payload.mainWorktree !== "string" || !path.isAbsolute(payload.mainWorktree)) {
    fail("mainWorktree must be an absolute path")
  }
  const worktree = path.resolve(payload.worktree)
  const mainWorktree = path.resolve(payload.mainWorktree)
  if (samePath(worktree, mainWorktree)) {
    fail("worktree and mainWorktree must be different paths")
  }
  return { event: payload.event, worktree, mainWorktree }
}

function linkTarget(linkPath) {
  const raw = fs.readlinkSync(linkPath)
  const target = raw.startsWith("\\\\?\\") ? raw.slice(4) : raw
  return path.resolve(path.dirname(linkPath), target)
}

function isLinkedTo(linkPath, expectedTarget) {
  const actual = canonicalPath(linkTarget(linkPath))
  const expected = canonicalPath(expectedTarget)
  return samePath(actual, expected)
}

function removeLink(linkPath) {
  try {
    fs.unlinkSync(linkPath)
  } catch (error) {
    const code = error && error.code
    if (code === "EPERM" || code === "EISDIR" || code === "ENOTDIR") {
      fs.rmdirSync(linkPath)
      return
    }
    throw error
  }
}

function createLink(target, linkPath) {
  const type = process.platform === "win32" ? "junction" : "dir"
  fs.symlinkSync(target, linkPath, type)
}

function requireMainModules(mainWorktree) {
  const mainModules = path.join(mainWorktree, "node_modules")
  const stats = lstatOrNull(mainModules)
  if (!stats) {
    fail(
      `${mainWorktree} has no node_modules; run "npm ci" in the main checkout (${mainWorktree}) and retry`,
    )
  }
  if (!fs.statSync(mainModules).isDirectory()) {
    fail(`${mainModules} is not a directory; run "npm ci" in the main checkout (${mainWorktree}) and retry`)
  }
  return mainModules
}

// Each workspace can keep its own node_modules when npm does not hoist its dependencies
// (tooling/sonar has its own eslint, @typescript-eslint/parser and typescript). A run in the
// worktree must resolve them the same way the main checkout does, so link every workspace that
// has a node_modules directory in the main checkout, not just the root one.
function readWorkspaceManifest(packageJsonPath) {
  try {
    return JSON.parse(fs.readFileSync(packageJsonPath, "utf8"))
  } catch (error) {
    fail(`cannot read ${packageJsonPath}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function workspacePatterns(manifest) {
  if (Array.isArray(manifest.workspaces)) return manifest.workspaces
  if (Array.isArray(manifest.workspaces?.packages)) return manifest.workspaces.packages
  return []
}

function globWorkspaceMatches(worktree, pattern) {
  if (typeof pattern !== "string") return []
  if (typeof fs.globSync !== "function") return []
  return fs.globSync(pattern, { cwd: worktree, withFileTypes: true })
}

function moduleRoots(worktree) {
  const roots = [""]
  const packageJsonPath = path.join(worktree, "package.json")
  if (!fs.existsSync(packageJsonPath)) return roots
  const manifest = readWorkspaceManifest(packageJsonPath)
  for (const pattern of workspacePatterns(manifest)) {
    for (const match of globWorkspaceMatches(worktree, pattern)) {
      const relative = path
        .relative(worktree, path.resolve(worktree, match.parentPath ?? ".", match.name ?? match))
        .split(path.sep)
        .join("/")
      if (relative && !relative.startsWith("..") && !roots.includes(relative)) roots.push(relative)
    }
  }
  return roots
}

function linkModuleRoot({ worktree, mainWorktree, relative }) {
  const label = relative ? `${relative}/node_modules` : "node_modules"
  const linkPath = path.join(worktree, relative, "node_modules")
  const mainModules = path.join(mainWorktree, relative, "node_modules")
  if (relative) {
    const mainStats = lstatOrNull(mainModules)
    if (!mainStats || !fs.statSync(mainModules).isDirectory()) return
  }
  const existing = lstatOrNull(linkPath)
  if (existing && !existing.isSymbolicLink()) {
    console.log(existing.isDirectory() ? `skipped: ${label} is a real directory` : `skipped: ${label} exists`)
    return
  }
  if (existing && isLinkedTo(linkPath, mainModules)) {
    console.log(`already linked ${label}`)
    return
  }
  if (existing) removeLink(linkPath)
  createLink(mainModules, linkPath)
  console.log(`linked ${label}`)
}

function prepare({ worktree, mainWorktree }) {
  if (!fs.existsSync(path.join(worktree, "package.json"))) {
    console.log("skipped: no package.json in worktree")
    return
  }
  const roots = moduleRoots(worktree)
  requireMainModules(mainWorktree)
  for (const relative of roots) {
    linkModuleRoot({ worktree, mainWorktree, relative })
  }
}

function cleanup({ worktree }) {
  if (!fs.existsSync(path.join(worktree, "package.json"))) {
    console.log("skipped: no package.json in worktree")
    return
  }
  for (const relative of moduleRoots(worktree)) {
    const label = relative ? `${relative}/node_modules` : "node_modules"
    const linkPath = path.join(worktree, relative, "node_modules")
    const existing = lstatOrNull(linkPath)
    if (!existing) {
      console.log(`skipped: no ${label}`)
      continue
    }
    if (!existing.isSymbolicLink()) {
      console.log(existing.isDirectory() ? `skipped: ${label} is a real directory` : `skipped: ${label} exists`)
      continue
    }
    removeLink(linkPath)
    console.log(`removed link ${label}`)
  }
}

try {
  const input = readInput()
  if (input.event === "prepare") prepare(input)
  else cleanup(input)
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
