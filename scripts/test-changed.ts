import { execFileSync, spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { ensureContainedEntry } from "../src/adapters/containment.ts"
import { resolveExecutable } from "../src/adapters/exec.ts"

/**
 * Runs the tests that cover what the branch changed.
 *
 * `test:fast` skips the adapters and the plugin on purpose: they are the slow tiers. But then an edit
 * to `src/adapters/git.ts` is validated only by the nine-minute suite, so nobody runs it and the fast
 * tier stays green on broken code. This script closes that hole: it maps every changed source file to
 * its test file and runs only those, in the seconds a change deserves.
 *
 * When nothing maps (schema, templates, presets, docs, a new module), the full suite runs: no mapping
 * is not a reason to check less.
 */
await ensureContainedEntry(import.meta.url, process.argv.slice(2))
const root = process.cwd()
const gitExecutable = resolveExecutable("git")
const dryRun = process.argv.includes("--dry-run")
const changed = changedFiles()
const code = changed.filter((file) => !isDocs(file))
const tests = [...new Set(code.map(testFor).filter(isString))]
const fallsBack = code.length === 0 || code.some(isShared)
const files = fallsBack ? [] : tests.filter((file) => existsSync(path.join(root, file)))

if (code.length === 0) {
  console.log(changed.length === 0 ? "nothing changed: no tests to run" : `${changed.length} files changed, all documentation: no tests to run`)
  process.exit(0)
}

if (dryRun) {
  console.log(`changed: ${code.length} files with code`)
  for (const file of code) {
    const mapping = fallsBack ? "" : ` -> ${testFor(file) ?? "(no test)"}`
    console.log(`  ${file}${mapping}`)
  }
  const targets = files.length ? files.join(", ") : "the full suite (no mapping)"
  console.log(fallsBack ? "would run: the full suite (shared change)" : `would run: ${targets}`)
  process.exit(0)
}

if (files.length === 0) {
  console.log(fallsBack ? "no test maps to this change: running the full suite" : "no changed source file has a test: running the full suite")
  run([])
} else {
  console.log(`changed: ${changed.length} files -> ${files.length} test files\n  ${files.join("\n  ")}`)
  run(files)
}

function run(files: string[]): never {
  const args = files.length ? files : ["test/**/*.test.ts"]
  const result = spawnSync(process.execPath, ["scripts/test-suite.ts", ...args], { cwd: root, stdio: "inherit" })
  process.exit(result.status ?? 1)
}

function changedFiles(): string[] {
  const base = mergeBase()
  const tracked = git(["diff", "--name-only", `${base}...HEAD`])
  const dirty = [...git(["diff", "--name-only"]), ...git(["diff", "--cached", "--name-only"])]
  const untracked = git(["ls-files", "--others", "--exclude-standard"])
  return [...new Set([...tracked, ...dirty, ...untracked].map((file) => file.trim()).filter(Boolean))]
}

function mergeBase(): string {
  for (const candidate of ["origin/main", "main", "origin/master", "master"]) {
    try {
      return execFileSync(gitExecutable, ["merge-base", "HEAD", candidate], { cwd: root, encoding: "utf8" }).trim()
    } catch {
      // The branch or the remote does not exist here: try the next one.
    }
  }
  return "HEAD~1"
}

function git(args: string[]): string[] {
  return execFileSync(gitExecutable, args, { cwd: root, encoding: "utf8" }).split("\n")
}

/** `src/adapters/git.ts` -> `test/adapters/git.test.ts`: the layout the repository already uses. */
function testFor(file: string): string | undefined {
  const match = /^src\/(.+)\/([^/]+)\.ts$/.exec(file)
  if (!match) return undefined
  return `test/${match[1]}/${match[2]}.test.ts`
}

/** Files whose effect is not confined to one module: they deserve the whole suite. */
function isShared(file: string): boolean {
  return /^(schema|templates|presets|skills|scripts)\//.test(file) || file === "package.json" || /^src\/(index|engine\/types|config\/types)\.ts$/.test(file)
}

/** Documentation changes no behavior: they run nothing. */
function isDocs(file: string): boolean {
  return /\.(md|mdx|txt)$/.test(file) || file.startsWith("docs/")
}

function isString(value: string | undefined): value is string {
  return typeof value === "string"
}
