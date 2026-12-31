import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ensureContainedEntry } from "../src/adapters/containment.ts"
import { resolveExecutable } from "../src/adapters/exec.ts"

/**
 * Plans the local checks affected by a branch or working-tree diff.
 *
 * The selector stays conservative: shared infrastructure, unmapped changes, uncertain contracts and
 * a missing merge base fall back to the complete plan instead of checking less. Every selected or
 * skipped check carries an explicit reason so shadow-mode reports can explain the plan.
 */
export interface ChangedFileMapping {
  readonly file: string
  readonly targets: readonly string[]
  readonly reason: string
}

export type FallbackKind = "shared" | "unmapped" | "missing-base" | "uncertain"

export interface ChangedChange {
  readonly file: string
  readonly status: "added" | "modified" | "deleted" | "renamed"
  readonly from?: string
  /** A deleted path that was moved to this new path does not need a test of its own. */
  readonly movedTo?: string
}

export interface ChangedTestPlan {
  readonly changed: readonly string[]
  readonly code: readonly string[]
  readonly docsOnly: boolean
  readonly fallback?: FallbackKind
  readonly fallbackReason?: string
  readonly entries: readonly ChangedFileMapping[]
  readonly nodeTests: readonly string[]
  readonly webTests: readonly string[]
}

export type SelectionMode = "selected" | "full" | "none"

export interface CheckSelectionPlan extends ChangedTestPlan {
  readonly nodeMode: SelectionMode
  readonly webMode: SelectionMode
  readonly checks: {
    readonly typecheck: { readonly mode: "full" | "none"; readonly reason: string }
    readonly lint: {
      readonly mode: "full" | "changed-files" | "none"
      readonly files: readonly string[]
      readonly reason: string
    }
    readonly e2e: { readonly mode: "full" | "none"; readonly reason: string }
  }
}

export interface DiscoveredChanges {
  readonly base?: string
  readonly missingBase: boolean
  readonly changes: readonly ChangedChange[]
  readonly files: readonly string[]
}

interface TestMapping {
  readonly targets: readonly string[]
  readonly web: boolean
  readonly reason: string
  /** A deleted test file has nothing to run and must not trigger the unmapped fallback. */
  readonly deletedTest?: boolean
}

export interface DependencyGraph {
  readonly importers: Map<string, Set<string>>
  readonly fileText: Map<string, string>
}

const GRAPH_IGNORED_DIRECTORIES = new Set(["node_modules", ".git", "dist", "dist-e2e", "coverage", "playwright-report", "test-results", ".idea"])
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".cjs"]
const graphCache = new Map<string, DependencyGraph>()
const IMPORT_PATTERN = /(?:from|import|require)[^"'\r\n]*["']([^"'\r\n]+)["']/g
const ASSET_URL_PATTERN = /new URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g
const NO_MAPPING: readonly TestMapping[] = [{ targets: [], web: false, reason: "no test covers this file" }]
const MERGE_BASE_CANDIDATES = ["origin/main", "main", "origin/master", "master"]

function normalize(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "")
}

function isDocs(file: string): boolean {
  if (file.startsWith("docs/")) return true
  if (!/\.(md|mdx|txt)$/.test(file)) return false
  // Markdown under runtime/source trees is content loaded by the product, not project documentation.
  if (/^(src|templates|presets|skills|schema|test|web|scripts|tooling|gui|\.dev-rover)\//.test(file)) return false
  return true
}

/** Shared or dynamic surfaces whose effect is not confined to one module: they deserve the full plan. */
export function sharedChangeReason(file: string): string | undefined {
  if (file.startsWith("skills/")) return "shared infrastructure: skills are loaded dynamically by the plugin"
  if (file.startsWith("templates/")) return "shared infrastructure: templates are loaded dynamically at runtime"
  if (file.startsWith("presets/")) return "shared infrastructure: presets are loaded dynamically at runtime"
  if (file.startsWith("schema/")) return "shared infrastructure: schema governs configuration and checks"
  if (file.startsWith(".dev-rover/")) return "shared infrastructure: repository check configuration"
  if (file === "package.json" || file === "package-lock.json" || file === "tooling/sonar/package.json" || file === "sonar-project.properties") {
    return "shared infrastructure: package or tooling manifest"
  }
  if (/^src\/(index|engine\/types|config\/types)\.ts$/.test(file)) return "shared infrastructure: core types or entry point"
  if (/^(vite\..*\.config\.ts|vitest\.web\.config\.ts|playwright\.config\.ts|tsconfig.*\.json)$/.test(file) || file === "web/tsconfig.json" || file === "tooling/sonar/tsconfig.json") {
    return "shared infrastructure: build, test or typecheck configuration"
  }
  return undefined
}

export function isSharedChange(file: string): boolean {
  return sharedChangeReason(file) !== undefined
}

function uncertainChangeReason(file: string): string | undefined {
  if (file === "gui/plugin.toml") return "uncertain contract: desktop manifest is loaded outside the module graph"
  return undefined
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
  return file.startsWith("web/src/") && /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(file) && !isWebTest(file) && file !== "web/src/test-setup.ts"
}

function isWebInput(file: string): boolean {
  if (file === "web/index.html" || file === "web/src/test-setup.ts" || file === "web/src/styles.css") return true
  if (file.startsWith("web/public/")) return true
  if (file.startsWith("web/src/") && !isWebTest(file) && /\.(css|scss|less|json|svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|html)$/.test(file)) return true
  return false
}

function isToolConfiguration(file: string): boolean {
  return /^(tooling\/sonar\/(eslint\.config\.js|tsconfig\.json)|eslint\.config\.[cm]?js|vitest\.config\.[cm]?ts)$/.test(file)
}

function isToolingOrSupport(file: string): boolean {
  return file.startsWith("scripts/") || file.startsWith("test/support/") || file.startsWith("test/fixtures/") || file.startsWith("tooling/") ||
    file.startsWith("web/") && !isWebSource(file) || file.startsWith("test/") && !isTestFile(file)
}

function relativeAbsolute(root: string, file: string): string {
  return path.resolve(root, file)
}

function allTestFiles(root: string): string[] {
  const graph = dependencyGraph(root)
  return [...graph.fileText.keys()]
    .map((absolute) => normalize(path.relative(root, absolute)))
    .filter(isTestFile)
    .sort((left, right) => left.localeCompare(right))
}

function allWebTests(root: string): string[] {
  return allTestFiles(root).filter(isWebTest)
}

function resolveExistingFile(fromFile: string, specifier: string): string | undefined {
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

/** Targets for an import that may point at a file deleted or moved out of the working tree. */
function resolveImportTargets(fromFile: string, specifier: string): string[] {
  if (!specifier.startsWith(".")) return []
  const base = path.resolve(path.dirname(fromFile), specifier)
  const existing = resolveExistingFile(fromFile, specifier)
  if (existing !== undefined) return [existing]
  if (SOURCE_EXTENSIONS.some((extension) => specifier.endsWith(extension))) return [base]
  return [...SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`), ...SOURCE_EXTENSIONS.map((extension) => path.join(base, `index${extension}`))]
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

function addImporter(importers: Map<string, Set<string>>, target: string, importer: string): void {
  const set = importers.get(target) ?? new Set<string>()
  set.add(importer)
  importers.set(target, set)
}

function recordImports(file: string, text: string, importers: Map<string, Set<string>>): void {
  for (const match of text.matchAll(IMPORT_PATTERN)) {
    for (const target of resolveImportTargets(file, match[1]!)) addImporter(importers, target, file)
  }
  // Runtime content loaded through new URL("./rules.md", import.meta.url) is an input of the file
  // that names it, even when it is Markdown or JSON rather than an importable module.
  for (const match of text.matchAll(ASSET_URL_PATTERN)) {
    const specifier = match[1]!
    if (!specifier.startsWith(".") || specifier.endsWith("/")) continue
    const target = resolveExistingFile(file, specifier) ?? path.resolve(path.dirname(file), specifier)
    addImporter(importers, target, file)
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

/** Drops the cached dependency graph so a later plan or task-input closure reads the current tree. */
export function invalidateDependencyGraphCache(root?: string): void {
  if (root === undefined) graphCache.clear()
  else graphCache.delete(root)
}

/** The dependency graph for `root`, read from the current tree after the last invalidation. */
export function dependencyGraphFor(root: string): DependencyGraph {
  return dependencyGraph(root)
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

function pathNeedles(target: string, root: string, testFile: string): string[] {
  const targetRelative = normalize(path.relative(root, target))
  const fromTest = normalize(path.relative(path.dirname(path.resolve(root, testFile)), target))
  const variants = new Set<string>()
  for (const value of [targetRelative, targetRelative.replaceAll("/", "\\"), fromTest, fromTest.replaceAll("/", "\\"), `./${fromTest}`]) {
    if (!value) continue
    variants.add(value)
    variants.add(value.replaceAll("/", "\\/"))
    variants.add(value.replaceAll(".", "\\."))
    variants.add(value.replaceAll("/", "\\/").replaceAll(".", "\\."))
  }
  return [...variants]
}

function collectPathMentions(target: string, graph: DependencyGraph, root: string, tests: Set<string>): void {
  for (const [file, text] of graph.fileText) {
    const relative = normalize(path.relative(root, file))
    if (!isTestFile(relative) || tests.has(relative)) continue
    if (pathNeedles(target, root, relative).some((needle) => text.includes(needle))) tests.add(relative)
  }
}

function relativeTestsImporting(target: string, root: string): string[] {
  const graph = dependencyGraph(root)
  const tests = collectImporters(target, graph, root)
  // A test may also read a tooling, fixture or config file by path instead of importing it.
  collectPathMentions(target, graph, root, tests)
  return [...tests].sort((left, right) => left.localeCompare(right))
}

function siblingWebTests(file: string, root: string): string[] {
  const base = file.replace(/\.(tsx?|jsx?)$/, "")
  return [`${base}.test.tsx`, `${base}.test.ts`].filter((candidate) => existsSync(path.join(root, candidate)))
}

function reasonForTargets(sameName: readonly string[], dependents: readonly string[], fallback: string): string {
  const parts: string[] = []
  if (sameName.length > 0) parts.push(`same-name test (${sameName.join(", ")})`)
  if (dependents.length > 0) parts.push(`reverse dependency (${dependents.length} test file(s) importing or referencing it transitively)`)
  if (parts.length === 0) parts.push(fallback)
  return parts.join("; ")
}

function mapSourceFile(file: string, root: string): TestMapping[] {
  const source = /^src\/(?:(.+)\/)?([^/]+)\.(ts|tsx|js|jsx|mjs|cjs)$/.exec(file)
  if (!source) return []
  const area = source[1] === undefined ? "" : `${source[1]}/`
  const test = `test/${area}${source[2]}.test.ts`
  const sameName = existsSync(path.join(root, test)) ? [test] : []
  const dependents = relativeTestsImporting(relativeAbsolute(root, file), root)
  const node = new Set<string>([...sameName, ...dependents.filter((candidate) => !isWebTest(candidate))])
  const web = dependents.filter(isWebTest)
  const mappings: TestMapping[] = []
  if (node.size > 0) {
    mappings.push({
      targets: [...node].sort((left, right) => left.localeCompare(right)),
      web: false,
      reason: reasonForTargets(sameName, dependents.filter((candidate) => !isWebTest(candidate)), "no same-name test or reverse dependency"),
    })
  }
  if (web.length > 0) {
    mappings.push({
      targets: web,
      web: true,
      reason: `reverse web dependency (${web.length} web test file(s) importing or referencing it transitively)`,
    })
  }
  return mappings.length > 0 ? mappings : [{ targets: [], web: false, reason: "no same-name test or reverse dependency" }]
}

function mapRuntimeAsset(file: string, root: string): TestMapping[] {
  const dependents = relativeTestsImporting(relativeAbsolute(root, file), root)
  const node = dependents.filter((candidate) => !isWebTest(candidate))
  const web = dependents.filter(isWebTest)
  const mappings: TestMapping[] = []
  if (node.length > 0) mappings.push({ targets: node, web: false, reason: "runtime asset referenced by tests or their imports" })
  if (web.length > 0) mappings.push({ targets: web, web: true, reason: "runtime asset referenced by web tests or their imports" })
  return mappings.length > 0 ? mappings : [{ targets: [], web: false, reason: "no test references this runtime asset" }]
}

function mapWebFile(file: string, root: string): TestMapping[] {
  const siblings = siblingWebTests(file, root)
  const dependents = relativeTestsImporting(relativeAbsolute(root, file), root).filter(isWebTest)
  const targets = new Set<string>([...siblings, ...dependents])
  if (targets.size === 0) {
    // A web entry point or asset with no direct test still affects every web test through the app.
    return [{ targets: allWebTests(root), web: true, reason: "web input with no direct test mapping: all web tests" }]
  }
  return [{
    targets: [...targets].sort((left, right) => left.localeCompare(right)),
    web: true,
    reason: reasonForTargets(siblings, dependents.filter((candidate) => !siblings.includes(candidate)), "no web test mapping"),
  }]
}

function mapToolingFile(file: string, root: string): TestMapping[] {
  const dependents = relativeTestsImporting(relativeAbsolute(root, file), root)
  const web = dependents.filter(isWebTest)
  const node = dependents.filter((candidate) => !isWebTest(candidate))
  const mappings: TestMapping[] = []
  if (node.length > 0) mappings.push({ targets: node, web: false, reason: "tooling, fixture or support file imported or referenced by tests" })
  if (web.length > 0) mappings.push({ targets: web, web: true, reason: "tooling, fixture or support file imported or referenced by web tests" })
  return mappings.length > 0 ? mappings : [...NO_MAPPING]
}

function mapGuiFile(file: string, root: string): TestMapping[] {
  const dependents = relativeTestsImporting(relativeAbsolute(root, file), root)
  const guiTests = allTestFiles(root).filter((candidate) => candidate.startsWith("test/gui/"))
  const targets = new Set<string>([...dependents, ...guiTests])
  return [{
    targets: [...targets].sort((left, right) => left.localeCompare(right)),
    web: false,
    reason: dependents.length > 0
      ? "desktop plugin input referenced by tests or their imports"
      : "desktop plugin input: all GUI tests",
  }]
}

function mapFile(file: string, root: string): TestMapping[] {
  if (isTestFile(file)) {
    if (!existsSync(path.join(root, file))) {
      return [{ targets: [], web: isWebTest(file), reason: "deleted test file: nothing to run", deletedTest: true }]
    }
    return [{ targets: [file], web: isWebTest(file), reason: "changed test file" }]
  }
  if (isSharedChange(file)) return []
  if (uncertainChangeReason(file) !== undefined) return []
  if (isWebInput(file)) {
    return [{ targets: allWebTests(root), web: true, reason: "web input: all web tests depend on it" }]
  }
  if (file.startsWith("src/") && !/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(file)) return mapRuntimeAsset(file, root)
  const source = mapSourceFile(file, root)
  if (source.length > 0) return source
  if (isWebSource(file)) return mapWebFile(file, root)
  if (file.startsWith("gui/")) return mapGuiFile(file, root)
  if (isToolingOrSupport(file)) return mapToolingFile(file, root)
  // Unmapped file: fall back to the full plan rather than checking less.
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

interface EntryClassification {
  readonly entry: ChangedFileMapping
  readonly kind: "shared" | "uncertain" | "mapped"
  readonly detail?: string
  readonly resolved: { readonly node: readonly string[]; readonly web: readonly string[] }
  readonly skipUnmapped: boolean
}

function changePrefix(change: ChangedChange | undefined): string {
  if (change === undefined) return ""
  if (change.status === "deleted") return "deleted file; "
  if (change.status === "renamed") return `moved from ${change.from ?? "?"}; `
  if (change.status === "added") return "new file; "
  return ""
}

function classifyEntry(file: string, change: ChangedChange | undefined, root: string): EntryClassification {
  const prefix = changePrefix(change)
  const sharedReason = sharedChangeReason(file)
  if (sharedReason !== undefined) {
    return {
      entry: { file, targets: [], reason: prefix + sharedReason },
      kind: "shared",
      detail: `${sharedReason} (${file})`,
      resolved: { node: [], web: [] },
      skipUnmapped: true,
    }
  }
  const uncertainReason = uncertainChangeReason(file)
  if (uncertainReason !== undefined) {
    return {
      entry: { file, targets: [], reason: prefix + uncertainReason },
      kind: "uncertain",
      detail: `${uncertainReason} (${file})`,
      resolved: { node: [], web: [] },
      skipUnmapped: true,
    }
  }
  const mappings = mapFile(file, root)
  const deletedTest = mappings.some((mapping) => mapping.deletedTest === true)
  const targets = mappings.flatMap((mapping) => mapping.targets)
  const reason = [...new Set(mappings.map((mapping) => mapping.reason))].join("; ")
  const resolved = resolveMapping(mappings, root)
  return {
    entry: { file, targets, reason: prefix + reason },
    kind: "mapped",
    resolved,
    skipUnmapped: deletedTest || change?.movedTo !== undefined,
  }
}

function selectionMode(fallback: FallbackKind | undefined, tests: readonly string[]): SelectionMode {
  if (fallback !== undefined) return "full"
  return tests.length > 0 ? "selected" : "none"
}

function typecheckCheck(code: readonly string[], fallback: FallbackKind | undefined, fallbackReason: string | undefined) {
  if (fallback !== undefined) return { mode: "full" as const, reason: `full fallback (${fallback}): ${fallbackReason ?? fallback}` }
  if (code.some((file) => /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(file))) {
    return { mode: "full" as const, reason: "whole-program typecheck has no per-file mode for changed TypeScript/JavaScript" }
  }
  return { mode: "none" as const, reason: "no type-checked source or configuration changed" }
}

function lintCheck(code: readonly string[], root: string, fallback: FallbackKind | undefined, fallbackReason: string | undefined) {
  if (fallback !== undefined) return { mode: "full" as const, files: [], reason: `full fallback (${fallback}): ${fallbackReason ?? fallback}` }
  const toolConfig = code.filter(isToolConfiguration)
  if (toolConfig.length > 0) {
    return { mode: "full" as const, files: [], reason: `tool configuration changed (${toolConfig.join(", ")}): lint every file` }
  }
  const lintable = code.filter((file) => /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(file) && existsSync(path.join(root, file)))
  if (lintable.length > 0) {
    return { mode: "changed-files" as const, files: lintable, reason: "ESLint on changed lintable files only; tool configuration or shared changes use full lint" }
  }
  return { mode: "none" as const, files: [], reason: "no lintable file changed" }
}

function e2eRelevant(file: string): boolean {
  return file.startsWith("web/") || file.startsWith("src/") || file.startsWith("gui/") || file.startsWith("test/e2e/") ||
    file === "scripts/build.ts" || file.startsWith("scripts/e2e-")
}

function e2eCheck(code: readonly string[], fallback: FallbackKind | undefined, fallbackReason: string | undefined) {
  if (fallback !== undefined) return { mode: "full" as const, reason: `full fallback (${fallback}): ${fallbackReason ?? fallback}` }
  if (code.some(e2eRelevant)) {
    return { mode: "full" as const, reason: "built application journeys have no per-file mapping; run in full for application or web inputs" }
  }
  return { mode: "none" as const, reason: "no application or web input changed" }
}

function checksFor(code: readonly string[], root: string, fallback: FallbackKind | undefined, fallbackReason: string | undefined): CheckSelectionPlan["checks"] {
  return {
    typecheck: typecheckCheck(code, fallback, fallbackReason),
    lint: lintCheck(code, root, fallback, fallbackReason),
    e2e: e2eCheck(code, fallback, fallbackReason),
  }
}

function chooseFallback(shared: string | undefined, uncertain: string | undefined, unmapped: readonly string[]): { fallback?: FallbackKind; fallbackReason?: string } {
  if (shared !== undefined) return { fallback: "shared", fallbackReason: shared }
  if (uncertain !== undefined) return { fallback: "uncertain", fallbackReason: uncertain }
  if (unmapped.length > 0) return { fallback: "unmapped", fallbackReason: `unmapped change: no test covers ${unmapped.join(", ")}` }
  return {}
}

interface AccumulatedEntries {
  readonly entries: ChangedFileMapping[]
  readonly node: Set<string>
  readonly web: Set<string>
  readonly shared: string | undefined
  readonly uncertain: string | undefined
  readonly unmapped: string[]
}

function accumulateEntries(code: readonly string[], changeByFile: ReadonlyMap<string, ChangedChange>, root: string): AccumulatedEntries {
  const entries: ChangedFileMapping[] = []
  const node = new Set<string>()
  const web = new Set<string>()
  const unmapped: string[] = []
  let shared: string | undefined
  let uncertain: string | undefined
  for (const file of code) {
    const classification = classifyEntry(file, changeByFile.get(file), root)
    entries.push(classification.entry)
    if (classification.kind === "shared") shared ??= classification.detail
    else if (classification.kind === "uncertain") uncertain ??= classification.detail
    else {
      for (const target of classification.resolved.node) node.add(target)
      for (const target of classification.resolved.web) web.add(target)
      if (!classification.skipUnmapped && classification.resolved.node.length === 0 && classification.resolved.web.length === 0) unmapped.push(file)
    }
  }
  return { entries, node, web, shared, uncertain, unmapped }
}

function docsOnlyPlan(ordered: readonly string[], root: string): CheckSelectionPlan {
  return {
    changed: ordered,
    code: [],
    docsOnly: ordered.length > 0,
    entries: [],
    nodeTests: [],
    webTests: [],
    nodeMode: "none",
    webMode: "none",
    checks: checksFor([], root, undefined, undefined),
  }
}

function checkSelectionFor(changed: readonly string[], root: string, changes: readonly ChangedChange[]): CheckSelectionPlan {
  const normalized = [...new Set(changed.map(normalize).filter(Boolean))]
  const changeByFile = new Map(changes.map((change) => [normalize(change.file), change]))
  const ordered = [...normalized].sort((left, right) => left.localeCompare(right))
  const code = ordered.filter((file) => !isDocs(file))
  if (code.length === 0) return docsOnlyPlan(ordered, root)
  const { entries, node, web, shared, uncertain, unmapped } = accumulateEntries(code, changeByFile, root)
  const { fallback, fallbackReason } = chooseFallback(shared, uncertain, unmapped)
  const nodeTests = fallback === undefined ? sorted(node) : []
  const webTests = fallback === undefined ? sorted(web) : []
  return {
    changed: ordered,
    code,
    docsOnly: false,
    ...(fallback !== undefined ? { fallback, fallbackReason } : {}),
    entries,
    nodeTests,
    webTests,
    nodeMode: selectionMode(fallback, nodeTests),
    webMode: selectionMode(fallback, webTests),
    checks: checksFor(code, root, fallback, fallbackReason),
  }
}

/** Pure planning over a changed file list; exported so the mapping is unit-tested without git. */
export function planChangedTests(files: readonly string[], root = process.cwd()): ChangedTestPlan {
  const plan = checkSelectionFor(files, root, [])
  return {
    changed: plan.changed,
    code: plan.code,
    docsOnly: plan.docsOnly,
    ...(plan.fallback !== undefined ? { fallback: plan.fallback, fallbackReason: plan.fallbackReason } : {}),
    entries: plan.entries,
    nodeTests: plan.nodeTests,
    webTests: plan.webTests,
  }
}

/** Full local-check plan, including typecheck, lint and end-to-end fallback decisions. */
export function planChangedChecks(files: readonly string[], root = process.cwd(), changes: readonly ChangedChange[] = []): CheckSelectionPlan {
  return checkSelectionFor(files, root, changes)
}

function statusForCode(code: string | undefined): ChangedChange["status"] {
  if (code === "A") return "added"
  if (code === "D") return "deleted"
  return "modified"
}

function renameChanges(code: string, oldPath: string, newPath: string): ChangedChange[] {
  if (code === "C") return [{ file: newPath, status: "added" }]
  return [
    { file: oldPath, status: "deleted", movedTo: newPath },
    { file: newPath, status: "renamed", from: oldPath },
  ]
}

interface StatusEntry {
  readonly changes: ChangedChange[]
  readonly next: number
}

function readStatusEntry(tokens: readonly string[], index: number): StatusEntry | undefined {
  const code = tokens[index]?.[0]
  if (code === undefined) return undefined
  if (code === "R" || code === "C") {
    const oldPath = tokens[index + 1]
    const newPath = tokens[index + 2]
    if (oldPath === undefined || newPath === undefined) return undefined
    return { changes: renameChanges(code, oldPath, newPath), next: index + 3 }
  }
  const file = tokens[index + 1]
  if (file === undefined) return undefined
  return { changes: [{ file, status: statusForCode(code) }], next: index + 2 }
}

function parseNameStatus(output: string): ChangedChange[] {
  const tokens = output.split("\0").filter(Boolean)
  const changes: ChangedChange[] = []
  let index = 0
  while (index < tokens.length) {
    const entry = readStatusEntry(tokens, index)
    if (entry === undefined) break
    changes.push(...entry.changes)
    index = entry.next
  }
  return changes
}

function gitOutput(root: string, args: string[]): string {
  return execFileSync(resolveExecutable("git"), args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] })
}

export function mergeBase(root: string): string | undefined {
  for (const candidate of MERGE_BASE_CANDIDATES) {
    try {
      const base = execFileSync(resolveExecutable("git"), ["merge-base", "HEAD", candidate], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
      if (base) return base
    } catch {
      // The branch or the remote does not exist here: try the next candidate.
    }
  }
  return undefined
}

function mergeChanges(groups: readonly ChangedChange[][]): ChangedChange[] {
  const byFile = new Map<string, ChangedChange>()
  for (const changes of groups) {
    for (const change of changes) {
      const existing = byFile.get(change.file)
      const replace = existing === undefined ||
        (existing.status === "deleted" && change.status !== "deleted") ||
        (change.status === "renamed" && existing.status !== "renamed")
      if (replace) byFile.set(change.file, change)
    }
  }
  return [...byFile.values()]
}

/** Reads merge-base, staged, unstaged, deleted, moved and untracked changes from Git. */
export function discoverChangedFiles(root: string): DiscoveredChanges {
  const base = mergeBase(root)
  if (base === undefined) {
    return { missingBase: true, changes: [], files: [] }
  }
  const committed = parseNameStatus(gitOutput(root, ["diff", "--name-status", "-M", "-z", `${base}...HEAD`]))
  const unstaged = parseNameStatus(gitOutput(root, ["diff", "--name-status", "-M", "-z"]))
  const staged = parseNameStatus(gitOutput(root, ["diff", "--name-status", "-M", "-z", "--cached"]))
  const untracked = gitOutput(root, ["ls-files", "--others", "--exclude-standard", "-z"])
    .split("\0")
    .filter(Boolean)
    .map((file): ChangedChange => ({ file, status: "added" }))
  const changes = mergeChanges([committed, staged, unstaged, untracked])
  const files = [...new Set(changes.map((change) => normalize(change.file)))].sort((left, right) => left.localeCompare(right))
  return { base, missingBase: false, changes, files }
}

/** Diff between two refs (for historical-diff shadow evaluation). */
export function discoverRefChanges(root: string, base: string, head: string): DiscoveredChanges {
  const changes = parseNameStatus(gitOutput(root, ["diff", "--name-status", "-M", "-z", base, head]))
  const files = [...new Set(changes.map((change) => normalize(change.file)))].sort((left, right) => left.localeCompare(right))
  return { base, missingBase: false, changes, files }
}

export function missingBasePlan(reason = "missing merge base: no merge base with origin/main, main, origin/master or master"): CheckSelectionPlan {
  return {
    changed: [],
    code: [],
    docsOnly: false,
    fallback: "missing-base",
    fallbackReason: reason,
    entries: [],
    nodeTests: [],
    webTests: [],
    nodeMode: "full",
    webMode: "full",
    checks: {
      typecheck: { mode: "full", reason: `full fallback (missing-base): ${reason}` },
      lint: { mode: "full", files: [], reason: `full fallback (missing-base): ${reason}` },
      e2e: { mode: "full", reason: `full fallback (missing-base): ${reason}` },
    },
  }
}

export function planChangedChecksFromGit(root = process.cwd()): { plan: CheckSelectionPlan; discovered: DiscoveredChanges; planningMs: number } {
  const started = performance.now()
  const discovered = discoverChangedFiles(root)
  const plan = discovered.missingBase
    ? missingBasePlan()
    : planChangedChecks(discovered.files, root, discovered.changes)
  return { plan, discovered, planningMs: performance.now() - started }
}

function noChangeMessage(plan: ChangedTestPlan): string {
  if (plan.changed.length === 0) return "nothing changed: no tests to run"
  return `${plan.changed.length} files changed, all documentation: no tests to run`
}

const FULL_FALLBACK_LABELS: Readonly<Record<FallbackKind, string>> = {
  shared: "shared change",
  unmapped: "no mapping",
  uncertain: "uncertain contract",
  "missing-base": "missing base",
}

function dryRunMapping(plan: CheckSelectionPlan, entry: ChangedFileMapping): string {
  if (plan.fallback === "shared" || plan.fallback === "uncertain") return ""
  const targets = entry.targets.length > 0 ? entry.targets.join(", ") : "(no test)"
  return ` -> ${targets}`
}

function dryRunLines(plan: CheckSelectionPlan): string[] {
  const targetList = [...plan.nodeTests, ...plan.webTests]
  const lines = [`changed: ${plan.code.length} files with code`]
  for (const entry of plan.entries) {
    const reason = entry.reason.length > 0 ? ` [${entry.reason}]` : ""
    lines.push(`  ${entry.file}${dryRunMapping(plan, entry)}${reason}`)
  }
  if (plan.fallback !== undefined) {
    lines.push(`would run: the full suite (${FULL_FALLBACK_LABELS[plan.fallback]})`)
    return lines
  }
  if (targetList.length > 0) lines.push(`would run: ${targetList.join(", ")}`)
  else lines.push("would run: the full suite (no mapping)")
  return lines
}

function unmappedMessage(plan: ChangedTestPlan): string {
  if (plan.fallbackReason !== undefined) return plan.fallbackReason
  return plan.entries.some((entry) => entry.targets.length > 0)
    ? "no test maps to this change: running the full suite"
    : "no changed source file has a test: running the full suite"
}

function planForRoot(root: string): CheckSelectionPlan {
  const discovered = discoverChangedFiles(root)
  return discovered.missingBase
    ? missingBasePlan()
    : planChangedChecks(discovered.files, root, discovered.changes)
}

function runFallback(root: string, plan: CheckSelectionPlan): never {
  if (plan.fallback === "unmapped") console.log(unmappedMessage(plan))
  else if (plan.fallback !== undefined) {
    console.log(`${FULL_FALLBACK_LABELS[plan.fallback]}: running the full suite`)
    if (plan.fallbackReason) console.log(`  ${plan.fallbackReason}`)
  }
  runFull(root)
}

function runSelected(root: string, plan: CheckSelectionPlan): never {
  const targetList = [...plan.nodeTests, ...plan.webTests]
  console.log(`changed: ${plan.changed.length} files -> ${targetList.length} test files\n  ${targetList.join("\n  ")}`)
  let status = 0
  if (plan.nodeTests.length > 0) status = runNodeScript(root, ["scripts/test-suite.ts", ...plan.nodeTests])
  if (status === 0 && plan.webTests.length > 0) status = runWebTests(root, plan.webTests)
  process.exit(status)
}

function commandLine(root: string): never {
  const plan = planForRoot(root)
  if (plan.code.length === 0 && plan.fallback === undefined) {
    console.log(noChangeMessage(plan))
    process.exit(0)
  }
  if (process.argv.includes("--dry-run")) {
    for (const line of dryRunLines(plan)) console.log(line)
    process.exit(0)
  }
  if (plan.fallback !== undefined) runFallback(root, plan)
  runSelected(root, plan)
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
