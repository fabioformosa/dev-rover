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

function prepare({ worktree, mainWorktree }) {
  if (!fs.existsSync(path.join(worktree, "package.json"))) {
    console.log("skipped: no package.json in worktree")
    return
  }
  const linkPath = path.join(worktree, "node_modules")
  const existing = lstatOrNull(linkPath)
  if (existing && !existing.isSymbolicLink()) {
    console.log(existing.isDirectory() ? "skipped: node_modules is a real directory" : "skipped: node_modules exists")
    return
  }
  if (existing && isLinkedTo(linkPath, path.join(mainWorktree, "node_modules"))) {
    console.log("already linked")
    return
  }
  const mainModules = requireMainModules(mainWorktree)
  if (existing) removeLink(linkPath)
  createLink(mainModules, linkPath)
  console.log("linked node_modules")
}

function cleanup({ worktree }) {
  const linkPath = path.join(worktree, "node_modules")
  const existing = lstatOrNull(linkPath)
  if (!existing) {
    console.log("skipped: no node_modules")
    return
  }
  if (!existing.isSymbolicLink()) {
    console.log(existing.isDirectory() ? "skipped: node_modules is a real directory" : "skipped: node_modules exists")
    return
  }
  removeLink(linkPath)
  console.log("removed link")
}

try {
  const input = readInput()
  if (input.event === "prepare") prepare(input)
  else cleanup(input)
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
