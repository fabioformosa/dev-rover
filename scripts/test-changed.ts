import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ensureContainedEntry } from "../src/adapters/containment.ts"
import { resolveExecutable } from "../src/adapters/exec.ts"

/**
 * Runs the tests that cover what the branch changed.
 *
 * A changed `src/<area>/<file>.ts` maps to `test/<area>/<file>.test.ts`. Web, script/tooling,
 * test-support and test-only changes map to the tests that cover them (a web test file, the test
 * file itself, or the tests that import the changed helper, transitively). Shared core changes
 * (schema, templates, presets, skills, root config, package files, core types) keep the full-suite
 * fallback, and documentation-only changes run nothing.
 */
export interface ChangedFileMapping {
  readonly file: string
  readonly targets: readonly string[]
}

export interface ChangedTestPlan {
  readonly changed: readonly string[]
  readonly code: readonly string[]
  readonly docsOnly: boolean
  readonly fallback?: "shared" | "unmapped"
  readonly entries: readonly ChangedFileMapping[]
  readonly nodeTests: readonly string[]
  readonly webTests: readonly string[]
}

interface TestMapping {
  readonly targets: readonly string[]
  readonly web: boolean
}

interface DependencyGraph {
  readonly importers: Map<string, Set<string>>
  readonly fileText: Map<string, string>
}

const GRAPH_IGNORED_DIRECTORIES = new Set(["node_modules", ".git", "dist", "dist-e2e", "coverage", "playwright-report", "test-results", ".idea"])
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".cjs"]
const graphCache = new Map<string, DependencyGraph>()
const IMPORT_PATTERN = /(?:from|import|require)[^"'\r\n]*["']([^"'\r\n]+)["']/g
const NO_MAPPING: readonly TestMapping[] = [{ targets: [], web: false }]

function normalize(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "")
}

function isDocs(file: string): boolean {
  return /\.(md|mdx|txt)$/.test(file) || file.startsWith("docs/")
}

/** Files whose effect is not confined to one module: they deserve the whole suite. */
export function isSharedChange(file: string): boolean {
  if (file.startsWith("schema/") || file.startsWith("templates/") || file.startsWith("presets/") || file.startsWith("skills/")) return true
  if (file === "package.json" || file === "package-lock.json" || file === "sonar-project.properties") return true
  if (file.startsWith(".dev-rover/")) return true
  if (/^src\/(index|engine\/types|config\/types)\.ts$/.test(file)) return true
  if (/^(vite\..*\.config\.ts|vitest\.web\.config\.ts|playwright\.config\.ts|tsconfig.*\.json)$/.test(file)) return true
  return file === "web/tsconfig.json"
}

function isNodeTest(file: string): boolean {
  return /^test\/.*\.test\.ts$/.test(file)
}

function isWebTest(file: string): boolean {
  return /^web\/src\/.*\.test\.tsx?$/.test(file)
}

function isTestFile(file: string): boolean {
  return isNodeTest(file) || isWebTest(file)
}

function isWebSource(file: string): boolean {
  return file.startsWith("web/src/") && !isWebTest(file)
}

function isToolingOrSupport(file: string): boolean {
  return file.startsWith("scripts/") || file.startsWith("test/support/") || file.startsWith("test/fixtures/") || file.startsWith("tooling/") || file.startsWith("web/") && !isWebSource(file) || file.startsWith("test/") && !isTestFile(file)
}

function resolveImport(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined
  const base = path.resolve(path.dirname(fromFile), specifier)
  const candidates = [base, ...SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`), ...SOURCE_EXTENSIONS.map((extension) => path.join(base, `index${extension}`))]
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // Try the next extension or index candidate.
    }
  }
  return undefined
}

function walkSourceFiles(root: string): string[] {
  const found: string[] = []
  const visit = (directory: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!GRAPH_IGNORED_DIRECTORIES.has(entry.name)) visit(path.join(directory, entry.name))
      } else if (entry.isFile() && SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
        found.push(path.join(directory, entry.name))
      }
    }
  }
  visit(root)
  return found
}

function recordImports(file: string, text: string, importers: Map<string, Set<string>>): void {
  for (const match of text.matchAll(IMPORT_PATTERN)) {
    const target = resolveImport(file, match[1]!)
    if (!target) continue
    const set = importers.get(target) ?? new Set<string>()
    set.add(file)
    importers.set(target, set)
  }
}

function dependencyGraph(root: string): DependencyGraph {
  const cached = graphCache.get(root)
  if (cached) return cached
  const importers = new Map<string, Set<string>>()
  const fileText = new Map<string, string>()
  for (const file of walkSourceFiles(root)) {
    let text: string
    try {
      text = readFileSync(file, "utf8")
    } catch {
      continue
    }
    fileText.set(file, text)
    recordImports(file, text, importers)
  }
  const graph = { importers, fileText }
  graphCache.set(root, graph)
  return graph
}

function collectImporters(target: string, graph: DependencyGraph, root: string): Set<string> {
  const seen = new Set<string>([target])
  const queue = [target]
  const tests = new Set<string>()
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const importer of graph.importers.get(current) ?? []) {
      if (seen.has(importer)) continue
      seen.add(importer)
      queue.push(importer)
      const relative = normalize(path.relative(root, importer))
      if (isTestFile(relative)) tests.add(relative)
    }
  }
  return tests
}

function collectPathMentions(target: string, graph: DependencyGraph, root: string, tests: Set<string>): void {
  const targetRelative = normalize(path.relative(root, target))
  const regexEscaped = targetRelative.replaceAll("/", "\\/").replaceAll(".", "\\.")
  const needles = [targetRelative, regexEscaped, targetRelative.replaceAll("/", "\\/"), targetRelative.replaceAll("/", "\\\\"), targetRelative.replaceAll("/", "\\")]
  for (const [file, text] of graph.fileText) {
    const relative = normalize(path.relative(root, file))
    if (isTestFile(relative) && !tests.has(relative) && needles.some((needle) => text.includes(needle))) tests.add(relative)
  }
}

function relativeTestsImporting(target: string, root: string): string[] {
  const graph = dependencyGraph(root)
  const tests = collectImporters(target, graph, root)
  // A test may also read a tooling/config file by path instead of importing it.
  collectPathMentions(target, graph, root, tests)
  return [...tests].sort((left, right) => left.localeCompare(right))
}

function siblingWebTests(file: string, root: string): string[] {
  const base = file.replace(/\.(tsx?|jsx?)$/, "")
  return [`${base}.test.tsx`, `${base}.test.ts`].filter((candidate) => existsSync(path.join(root, candidate)))
}

function mapSourceFile(file: string, root: string): TestMapping[] {
  const source = /^src\/(.+)\/([^/]+)\.ts$/.exec(file)
  if (!source) return []
  const test = `test/${source[1]}/${source[2]}.test.ts`
  return [{ targets: existsSync(path.join(root, test)) ? [test] : [], web: false }]
}

function mapWebFile(file: string, root: string): TestMapping[] {
  const siblings = siblingWebTests(file, root)
  if (siblings.length > 0) return [{ targets: siblings, web: true }]
  const dependents = relativeTestsImporting(path.join(root, file), root).filter(isWebTest)
  return [{ targets: dependents, web: true }]
}

function mapToolingFile(file: string, root: string): TestMapping[] {
  const dependents = relativeTestsImporting(path.join(root, file), root)
  const web = dependents.filter(isWebTest)
  const node = dependents.filter((candidate) => !isWebTest(candidate))
  const mappings: TestMapping[] = []
  if (node.length > 0) mappings.push({ targets: node, web: false })
  if (web.length > 0) mappings.push({ targets: web, web: true })
  return mappings.length > 0 ? mappings : [...NO_MAPPING]
}

function mapFile(file: string, root: string): TestMapping[] | undefined {
  if (isTestFile(file)) return [{ targets: [file], web: isWebTest(file) }]
  if (isSharedChange(file)) return undefined
  const source = mapSourceFile(file, root)
  if (source.length > 0) return source
  if (isWebSource(file)) return mapWebFile(file, root)
  if (isToolingOrSupport(file)) return mapToolingFile(file, root)
  // Unmapped file: existing behaviour falls back to the full suite rather than checking less.
  return [...NO_MAPPING]
}

function resolveMapping(mappings: readonly TestMapping[], root: string): { node: string[]; web: string[] } {
  const node: string[] = []
  const web: string[] = []
  for (const mapping of mappings) {
    for (const target of mapping.targets) {
      if (!existsSync(path.join(root, target))) continue
      if (mapping.web) web.push(target)
      else node.push(target)
    }
  }
  return { node, web }
}

function sorted(values: Set<string>): string[] {
  return [...values].sort((left, right) => left.localeCompare(right))
}

/** Pure planning over a changed file list; exported so the mapping is unit-tested without git. */
export function planChangedTests(files: readonly string[], root = process.cwd()): ChangedTestPlan {
  const changed = [...new Set(files.map(normalize).filter(Boolean))].sort((left, right) => left.localeCompare(right))
  const code = changed.filter((file) => !isDocs(file))
  if (code.length === 0) {
    return { changed, code, docsOnly: changed.length > 0, entries: [], nodeTests: [], webTests: [] }
  }
  const entries: ChangedFileMapping[] = []
  const node = new Set<string>()
  const web = new Set<string>()
  let shared = false
  for (const file of code) {
    if (isSharedChange(file)) {
      shared = true
      entries.push({ file, targets: [] })
      continue
    }
    const mappings = mapFile(file, root) ?? NO_MAPPING
    entries.push({ file, targets: mappings.flatMap((mapping) => mapping.targets) })
    const resolved = resolveMapping(mappings, root)
    for (const target of resolved.node) node.add(target)
    for (const target of resolved.web) web.add(target)
  }
  let fallback: "shared" | "unmapped" | undefined
  if (shared) fallback = "shared"
  else if (node.size === 0 && web.size === 0) fallback = "unmapped"
  return {
    changed,
    code,
    docsOnly: false,
    ...(fallback ? { fallback } : {}),
    entries,
    nodeTests: fallback ? [] : sorted(node),
    webTests: fallback ? [] : sorted(web),
  }
}

function noChangeMessage(plan: ChangedTestPlan): string {
  if (plan.changed.length === 0) return "nothing changed: no tests to run"
  return `${plan.changed.length} files changed, all documentation: no tests to run`
}

function dryRunLines(plan: ChangedTestPlan): string[] {
  const targetList = [...plan.nodeTests, ...plan.webTests]
  const lines = [`changed: ${plan.code.length} files with code`]
  for (const entry of plan.entries) {
    const mapping = plan.fallback === "shared" ? "" : ` -> ${entry.targets.join(", ") || "(no test)"}`
    lines.push(`  ${entry.file}${mapping}`)
  }
  let suffix = ""
  if (plan.fallback === "shared") suffix = " (shared change)"
  else if (plan.fallback === "unmapped") suffix = " (no mapping)"
  if (plan.fallback) lines.push(`would run: the full suite${suffix}`)
  else if (targetList.length > 0) lines.push(`would run: ${targetList.join(", ")}`)
  else lines.push("would run: the full suite (no mapping)")
  return lines
}

function unmappedMessage(plan: ChangedTestPlan): string {
  return plan.entries.some((entry) => entry.targets.length > 0)
    ? "no test maps to this change: running the full suite"
    : "no changed source file has a test: running the full suite"
}

function commandLine(root: string): never {
  const dryRun = process.argv.includes("--dry-run")
  const plan = planChangedTests(changedFiles(root), root)
  if (plan.code.length === 0) {
    console.log(noChangeMessage(plan))
    process.exit(0)
  }
  if (dryRun) {
    for (const line of dryRunLines(plan)) console.log(line)
    process.exit(0)
  }
  if (plan.fallback === "shared") {
    console.log("shared change: running the full suite")
    runFull(root)
  }
  if (plan.fallback === "unmapped") {
    console.log(unmappedMessage(plan))
    runFull(root)
  }
  const targetList = [...plan.nodeTests, ...plan.webTests]
  console.log(`changed: ${plan.changed.length} files -> ${targetList.length} test files\n  ${targetList.join("\n  ")}`)
  let status = 0
  if (plan.nodeTests.length > 0) status = runNodeScript(root, ["scripts/test-suite.ts", ...plan.nodeTests])
  if (status === 0 && plan.webTests.length > 0) status = runWebTests(root, plan.webTests)
  process.exit(status)
}

function changedFiles(root: string): string[] {
  const base = mergeBase(root)
  const tracked = git(root, ["diff", "--name-only", `${base}...HEAD`])
  const dirty = [...git(root, ["diff", "--name-only"]), ...git(root, ["diff", "--cached", "--name-only"])]
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard"])
  return [...new Set([...tracked, ...dirty, ...untracked].map((file) => file.trim()).filter(Boolean))]
}

function mergeBase(root: string): string {
  const gitExecutable = resolveExecutable("git")
  for (const candidate of ["origin/main", "main", "origin/master", "master"]) {
    try {
      return execFileSync(gitExecutable, ["merge-base", "HEAD", candidate], { cwd: root, encoding: "utf8" }).trim()
    } catch {
      // The branch or the remote does not exist here: try the next one.
    }
  }
  return "HEAD~1"
}

function git(root: string, args: string[]): string[] {
  return execFileSync(resolveExecutable("git"), args, { cwd: root, encoding: "utf8" }).split("\n")
}

function runNodeScript(root: string, args: string[]): number {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" })
  return result.status ?? 1
}

function runFull(root: string): never {
  process.exit(runNodeScript(root, ["scripts/test-suite.ts", "test/**/*.test.ts"]))
}

function runWebTests(root: string, files: readonly string[]): number {
  const vitest = path.join(root, "node_modules", "vitest", "vitest.mjs")
  const result = spawnSync(process.execPath, [vitest, "run", "--config", "vitest.web.config.ts", ...files], { cwd: root, stdio: "inherit" })
  return result.status ?? 1
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await ensureContainedEntry(import.meta.url, process.argv.slice(2))
  commandLine(process.cwd())
}
