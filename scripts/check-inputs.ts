import { createHash } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import path from "node:path"
import {
  NODE_ALL_FACET,
  NODE_SHARD_FACETS,
  OUTPUT_TAIL_LIMIT,
  cacheKey,
  listWorkingFiles,
  lookupFacet,
  recordFacet,
  type CacheIdentity,
  type CacheScope,
  type CheckCacheEntry,
  type CheckCacheHit,
  type Facet,
  type TreeSnapshot,
} from "./check-cache.ts"
import {
  dependencyGraphFor,
  discoverChangedFiles,
  invalidateDependencyGraphCache,
  planChangedChecks,
  type DependencyGraph,
  type FallbackKind,
} from "./test-changed.ts"
import { balanceShards, SHARD_NAMES, testFiles, type ShardName } from "./test-shards.ts"

/**
 * Verified task inputs for green-result reuse.
 *
 * A task's cache identity is bound to its command, the relevant transitive source closure,
 * configuration, toolchain, lock inputs and allow-listed environment. Unrelated edits therefore
 * keep a green result reusable while dependency/config/toolchain/environment changes invalidate it.
 * When the selector reports uncertainty (shared, uncertain, unmapped or missing-base fallback) or
 * a task closure cannot be declared completely, the identity scopes to the whole checkout content
 * instead: full invalidation is the safe fallback.
 */

export const TASK_COMMANDS: Readonly<Record<Facet, string>> = {
  typecheck: "tsc --noEmit && tsc -p web/tsconfig.json --noEmit",
  lint: "eslint --config tooling/sonar/eslint.config.js .",
  "test-plugin": "node scripts/test-shard.ts plugin",
  "test-contract": "node scripts/test-shard.ts contract",
  "test-rest": "node scripts/test-shard.ts rest",
  "test-node": 'node scripts/test-suite.ts "test/**/*.test.ts"',
  "test-web": "vitest run --config vitest.web.config.ts",
  "test-e2e-web": "node scripts/e2e-build.ts && playwright test --config playwright.config.ts",
}

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
const CODE_EXTENSIONS = [...SOURCE_EXTENSIONS, ".d.ts"]
const LINT_IGNORED_PREFIXES = ["dist/", "dist-e2e/", "node_modules/"]
const SHARED_INPUT_PREFIXES = ["skills/", "templates/", "presets/", "schema/", ".dev-rover/"]
const SHARED_CONFIG_PATTERNS = [
  /^(?:vite\..*\.config\.ts|vitest\.web\.config\.ts|playwright\.config\.ts|tsconfig.*\.json|eslint\.config\.[cm]?js|sonar-project\.properties)$/,
  /^web\/tsconfig\.json$/,
  /^tooling\/sonar\/tsconfig\.json$/,
  /^\.dev-rover\//,
]

/** Tooling that owns the reuse decision and resource limits: changing it invalidates every entry. */
const GLOBAL_CONFIG_FILES = [
  "package.json",
  "tooling/sonar/package.json",
  ".npmrc",
  ".gitignore",
  "scripts/check-cache.ts",
  "scripts/check-inputs.ts",
  "scripts/check-facet.ts",
  "scripts/check-orchestrator.ts",
  "scripts/test-suite.ts",
  "scripts/test-shard.ts",
  "scripts/test-shards.ts",
  "scripts/test-shard-timings.ts",
  "scripts/test-changed.ts",
  "scripts/slot-pool.ts",
  "scripts/suite-lock.ts",
  "scripts/private-temp.ts",
  "scripts/contained-path.ts",
  "scripts/run-contained.ts",
  "test/support/temp.ts",
  "src/adapters/containment.ts",
  "src/adapters/exec.ts",
] as const

const FACET_CONFIG_FILES: Readonly<Record<Facet, readonly string[]>> = {
  typecheck: ["tsconfig.json", "web/tsconfig.json", "tooling/sonar/tsconfig.json"],
  lint: ["tooling/sonar/eslint.config.js", "tooling/sonar/tsconfig.json", "tsconfig.json", "eslint.config.js", "eslint.config.mjs", "eslint.config.cjs"],
  "test-plugin": [],
  "test-contract": [],
  "test-rest": [],
  "test-node": [],
  "test-web": ["vitest.web.config.ts", "web/tsconfig.json", "tsconfig.json"],
  "test-e2e-web": ["playwright.config.ts", "scripts/e2e-config.ts", "scripts/e2e-build.ts", "scripts/build.ts", "vite.web.config.ts", "web/tsconfig.json", "tsconfig.json"],
}

const LOCK_CANDIDATES = [
  "package-lock.json",
  "tooling/sonar/package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
] as const

const TOOLCHAIN_PACKAGES = [
  "typescript",
  "vitest",
  "@playwright/test",
  "eslint",
  "eslint-plugin-sonarjs",
  "@typescript-eslint/parser",
] as const

const TOOLCHAIN_LOCATIONS = ["node_modules", "tooling/sonar/node_modules"] as const

const BASE_DECLARED_ENV_KEYS = [
  "NODE_OPTIONS",
  "NODE_ENV",
  "TZ",
  "LANG",
  "LC_ALL",
  "CI",
  "DEV_ROVER_CACHE_FLAGS",
  "DEV_ROVER_FLAGS",
] as const

const E2E_ENV_KEYS = ["PLAYWRIGHT_BROWSERS_PATH"] as const

/** Allow-listed environment inputs per task; secrets and per-run slot/lock tokens are never included. */
export function declaredEnvironmentKeys(facet: Facet): readonly string[] {
  const keys: string[] = [...BASE_DECLARED_ENV_KEYS]
  if (facet === "test-e2e-web") keys.push(...E2E_ENV_KEYS)
  return [...new Set(keys)].sort((left, right) => left.localeCompare(right))
}

function canonicalCommand(facet: Facet, args: readonly string[]): string {
  const base = TASK_COMMANDS[facet]
  return args.length === 0 ? base : `${base}\0args:${JSON.stringify(args)}`
}

interface FacetAnalysis {
  readonly scope: CacheScope
  readonly inputs: readonly string[]
  readonly inputDigest: string
  readonly configDigest: string
  readonly locks: string
  readonly uncertainty?: string
}

export interface TaskInputContext {
  readonly root: string
  readonly snapshotContent: string
  readonly files: readonly string[]
  readonly fileSet: ReadonlySet<string>
  readonly directories: ReadonlySet<string>
  readonly changesFallback?: { readonly kind: FallbackKind; readonly reason: string }
  readonly forward: ReadonlyMap<string, readonly string[]>
  readonly graphText: ReadonlyMap<string, string>
  readonly analyses: Map<Facet, FacetAnalysis>
}

function normalizeRelative(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "")
}

function relativeInside(root: string, absolute: string): string | undefined {
  const relative = path.relative(root, absolute)
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return undefined
  return normalizeRelative(relative)
}

function absoluteInside(root: string, relative: string): string {
  return path.resolve(root, relative)
}

function resolveChangedFallback(root: string): TaskInputContext["changesFallback"] {
  try {
    const discovered = discoverChangedFiles(root)
    if (discovered.missingBase) return { kind: "missing-base", reason: "missing merge base" }
    if (discovered.files.length === 0) return undefined
    const plan = planChangedChecks(discovered.files, root, discovered.changes)
    if (plan.fallback === undefined) return undefined
    return { kind: plan.fallback, reason: plan.fallbackReason ?? plan.fallback }
  } catch (error) {
    return { kind: "missing-base", reason: error instanceof Error ? error.message : String(error) }
  }
}

function forwardEdges(root: string, graph: DependencyGraph): Map<string, readonly string[]> {
  const forward = new Map<string, Set<string>>()
  for (const [target, importers] of graph.importers) {
    const targetRelative = relativeInside(root, target)
    if (targetRelative === undefined) continue
    const targetAbsolute = path.resolve(absoluteInside(root, targetRelative))
    for (const importer of importers) {
      const importerRelative = relativeInside(root, importer)
      if (importerRelative === undefined) continue
      const key = path.resolve(absoluteInside(root, importerRelative))
      let targets = forward.get(key)
      if (targets === undefined) {
        targets = new Set<string>()
        forward.set(key, targets)
      }
      targets.add(targetAbsolute)
    }
  }
  return new Map([...forward].map(([key, targets]) => [key, [...targets]]))
}

function directoriesOf(files: readonly string[]): Set<string> {
  const directories = new Set<string>()
  for (const file of files) {
    let current = file
    for (;;) {
      const index = current.lastIndexOf("/")
      if (index <= 0) break
      current = current.slice(0, index)
      directories.add(current)
    }
  }
  return directories
}

/**
 * Builds an immutable view of the tree for task-input scopes. It always reads the current tree and
 * invalidates the selector graph cache first, so a stale graph can never drive a scoped identity.
 */
export function createTaskInputContext(root: string, snapshot: TreeSnapshot): TaskInputContext | undefined {
  const resolvedRoot = path.resolve(root)
  const files = listWorkingFiles(resolvedRoot)
  if (files === undefined) return undefined
  invalidateDependencyGraphCache(resolvedRoot)
  const changesFallback = resolveChangedFallback(resolvedRoot)
  const graph = dependencyGraphFor(resolvedRoot)
  return {
    root: resolvedRoot,
    snapshotContent: snapshot.content,
    files,
    fileSet: new Set(files),
    directories: directoriesOf(files),
    ...(changesFallback !== undefined ? { changesFallback } : {}),
    forward: forwardEdges(resolvedRoot, graph),
    graphText: graph.fileText,
    analyses: new Map(),
  }
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/** Digests relative paths and their working-tree bytes; a missing path keeps an explicit marker. */
function digestFiles(root: string, files: readonly string[]): string {
  const hash = createHash("sha256")
  const ordered = [...new Set(files)].sort((left, right) => left.localeCompare(right))
  for (const file of ordered) {
    hash.update(file)
    hash.update("\0")
    try {
      const bytes = readFileSync(path.resolve(root, file))
      hash.update("f")
      hash.update(bytes)
    } catch {
      hash.update("m")
    }
    hash.update("\0")
  }
  return hash.digest("hex")
}

function isDocumentationFile(file: string): boolean {
  if (file.startsWith("docs/")) return true
  if (!/\.(md|mdx|txt)$/i.test(file)) return false
  if (/^(src|templates|presets|skills|schema|test|web|scripts|tooling|gui|\.dev-rover)\//.test(file)) return false
  return true
}

function isCodeFile(file: string): boolean {
  return CODE_EXTENSIONS.some((extension) => file.endsWith(extension))
}

function isWebTest(file: string): boolean {
  return /^web\/src\/.*\.test\.tsx?$/.test(file)
}

function isNodeTest(file: string): boolean {
  return /^test\/.*\.test\.ts$/.test(file)
}

function isSharedConfigFile(file: string): boolean {
  return SHARED_CONFIG_PATTERNS.some((pattern) => pattern.test(file))
}

function sharedInputFiles(context: TaskInputContext): string[] {
  return context.files.filter((file) => SHARED_INPUT_PREFIXES.some((prefix) => file.startsWith(prefix)))
}

function shardTestFiles(context: TaskInputContext, shard: ShardName): string[] | undefined {
  const testDir = path.join(context.root, "test")
  try {
    if (!statSync(testDir).isDirectory()) return undefined
  } catch {
    return undefined
  }
  const relative = testFiles(testDir)
    .map((file) => relativeInside(context.root, file))
    .filter((file): file is string => file !== undefined)
    .sort((left, right) => left.localeCompare(right))
  if (relative.length === 0) return undefined
  return balanceShards(relative, undefined, SHARD_NAMES)[shard]
}

function nodeTestFiles(context: TaskInputContext, facet: Facet): string[] | undefined {
  if (facet === "test-node") {
    const all = context.files.filter(isNodeTest)
    return all.length > 0 ? all : undefined
  }
  if (NODE_SHARD_FACETS.includes(facet)) {
    const shard = facet.slice("test-".length) as ShardName
    return shardTestFiles(context, shard)
  }
  return undefined
}

/** Reads a source file's text from the dependency graph snapshot; non-source assets need no scan. */
function sourceText(context: TaskInputContext, relative: string): string | undefined {
  return context.graphText.get(path.resolve(context.root, relative))
}

function existsOnDisk(root: string, relative: string): boolean {
  try {
    statSync(path.resolve(root, relative))
    return true
  } catch {
    return false
  }
}

/** A missing relative import stays in the input set as a marker; an ignored existing file does not. */
function isWorkingOrMissing(context: TaskInputContext, relative: string): boolean {
  return context.fileSet.has(relative) || !existsOnDisk(context.root, relative)
}

function looksLikePath(value: string): boolean {
  if (!value || value.length > 260 || /\s/.test(value)) return false
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return false
  if (/[*?[\]{}()<>|]/.test(value)) return false
  const hasExtension = /\.[a-z0-9]{1,10}$/i.test(value)
  const hasSeparator = value.includes("/") || value.includes("\\")
  return hasExtension || hasSeparator
}

function addDirectoryFiles(context: TaskInputContext, directoryRelative: string, add: (relative: string) => void): void {
  if (directoryRelative === "") return
  const trimmed = directoryRelative.endsWith("/") ? directoryRelative.slice(0, -1) : directoryRelative
  if (trimmed === "") return
  const prefix = `${trimmed}/`
  for (const file of context.files) {
    if (file.startsWith(prefix)) add(file)
  }
}

function addLiteralReferences(
  context: TaskInputContext,
  text: string,
  fromRelative: string,
  add: (relative: string) => void,
): void {
  const fromAbsolute = absoluteInside(context.root, fromRelative)
  const fromDirectory = path.dirname(fromAbsolute)
  const consider = (candidate: string, directoryOnly: boolean): void => {
    const cleaned = candidate.replaceAll("\\\\", "/").replaceAll("\\", "/").split(/[?#]/)[0] ?? ""
    if (!looksLikePath(cleaned)) return
    if (directoryOnly && !cleaned.endsWith("/")) return
    const tries = new Set<string>()
    for (const base of [context.root, fromDirectory]) {
      let resolved: string
      try {
        resolved = path.resolve(base, cleaned)
      } catch {
        continue
      }
      const relative = relativeInside(context.root, resolved)
      if (relative !== undefined) tries.add(relative)
    }
    for (const relative of tries) {
      if (context.fileSet.has(relative)) add(relative)
      else if (context.directories.has(relative)) addDirectoryFiles(context, relative, add)
    }
  }
  for (const match of text.matchAll(/"((?:\\.|[^"\\\r\n])*)"/g)) {
    const candidate = match[1] ?? ""
    if (candidate) consider(candidate, candidate.endsWith("/") || candidate.endsWith("\\"))
  }
  for (const match of text.matchAll(/'((?:\\.|[^'\\\r\n])*)'/g)) {
    const candidate = match[1] ?? ""
    if (candidate) consider(candidate, candidate.endsWith("/") || candidate.endsWith("\\"))
  }
  for (const match of text.matchAll(/`((?:\\.|[^`\\])*)`/g)) {
    const body = match[1] ?? ""
    const interpolation = body.indexOf("${")
    if (interpolation === -1) {
      consider(body, body.endsWith("/"))
      continue
    }
    const prefix = body.slice(0, interpolation)
    if (prefix.length > 0 && (prefix.endsWith("/") || prefix.endsWith("\\"))) consider(prefix, true)
  }
}

interface ClosureResult {
  readonly files: ReadonlySet<string>
  readonly uncertainty?: string
}

/** Forward import/asset and literal-reference closure from the seed files. */
function collectClosure(context: TaskInputContext, seeds: readonly string[], scanLiterals = true): ClosureResult {
  const files = new Set<string>()
  const seen = new Set<string>()
  const queue: string[] = []
  let uncertainty: string | undefined
  const add = (relative: string): void => {
    const normalized = normalizeRelative(relative)
    if (!normalized || normalized.startsWith("..") || path.isAbsolute(normalized)) return
    if (!seen.has(normalized)) {
      seen.add(normalized)
      files.add(normalized)
      queue.push(normalized)
    }
  }
  for (const seed of seeds) add(seed)
  while (queue.length > 0) {
    const relative = queue.shift()!
    const absolute = path.resolve(absoluteInside(context.root, relative))
    for (const target of context.forward.get(absolute) ?? []) {
      const targetRelative = relativeInside(context.root, target)
      if (targetRelative === undefined) {
        uncertainty ??= `relative import leaves the checkout: ${relative}`
        continue
      }
      if (!isWorkingOrMissing(context, targetRelative)) continue
      add(targetRelative)
    }
    if (!scanLiterals) continue
    const text = sourceText(context, relative)
    if (text !== undefined) addLiteralReferences(context, text, relative, add)
  }
  return uncertainty === undefined ? { files } : { files, uncertainty }
}

function typecheckInputs(context: TaskInputContext): ClosureResult {
  const files = new Set<string>(context.files.filter(isCodeFile))
  for (const relative of [...files]) {
    for (const target of context.forward.get(path.resolve(absoluteInside(context.root, relative))) ?? []) {
      const targetRelative = relativeInside(context.root, target)
      if (targetRelative === undefined || isCodeFile(targetRelative) || !isWorkingOrMissing(context, targetRelative)) continue
      files.add(targetRelative)
    }
  }
  return { files }
}

function lintInputs(context: TaskInputContext): ClosureResult {
  return {
    files: new Set(context.files.filter((file) => !isDocumentationFile(file) && !LINT_IGNORED_PREFIXES.some((prefix) => file.startsWith(prefix)))),
  }
}

function webInputs(context: TaskInputContext): ClosureResult {
  const webTests = context.files.filter(isWebTest)
  if (webTests.length === 0) return { files: new Set(), uncertainty: "no web test files to declare" }
  const closure = collectClosure(context, webTests)
  const files = new Set<string>(closure.files)
  for (const file of context.files) if (file.startsWith("web/")) files.add(file)
  return { files, uncertainty: closure.uncertainty }
}

function e2eInputs(context: TaskInputContext): ClosureResult {
  const files = new Set<string>()
  for (const file of context.files) {
    if (file.startsWith("web/") || file.startsWith("src/") || file.startsWith("gui/") || file.startsWith("test/e2e/") || file === "scripts/build.ts" || /^scripts\/e2e-.*\.ts$/.test(file)) {
      files.add(file)
    }
  }
  for (const file of sharedInputFiles(context)) files.add(file)
  const seeds = context.files.filter((file) => file.startsWith("test/e2e/") && SOURCE_EXTENSIONS.some((extension) => file.endsWith(extension)))
  const closure = collectClosure(context, seeds)
  for (const file of closure.files) files.add(file)
  return { files, uncertainty: closure.uncertainty }
}

function nodeInputs(context: TaskInputContext, facet: Facet): ClosureResult {
  const seeds = nodeTestFiles(context, facet)
  if (seeds === undefined || seeds.length === 0) return { files: new Set(), uncertainty: `no test files to declare for ${facet}` }
  const closure = collectClosure(context, seeds)
  const files = new Set<string>(closure.files)
  for (const file of sharedInputFiles(context)) files.add(file)
  return { files, uncertainty: closure.uncertainty }
}

function inputsForFacet(context: TaskInputContext, facet: Facet): ClosureResult {
  if (facet === "typecheck") return typecheckInputs(context)
  if (facet === "lint") return lintInputs(context)
  if (facet === "test-web") return webInputs(context)
  if (facet === "test-e2e-web") return e2eInputs(context)
  return nodeInputs(context, facet)
}

function configurationFiles(context: TaskInputContext, facet: Facet): string[] {
  const files = new Set<string>(GLOBAL_CONFIG_FILES)
  const expandable = new Set<string>(FACET_CONFIG_FILES[facet])
  for (const file of FACET_CONFIG_FILES[facet]) files.add(file)
  for (const file of context.files) {
    if (isSharedConfigFile(file)) {
      files.add(file)
      expandable.add(file)
    }
    if (facet === "lint" && file.startsWith("tooling/sonar/")) {
      files.add(file)
      expandable.add(file)
    }
  }
  const seeds = [...expandable].filter((file) => context.fileSet.has(file))
  const closure = collectClosure(context, seeds, false)
  for (const file of closure.files) files.add(file)
  return [...files].sort((left, right) => left.localeCompare(right))
}

function lockDigest(context: TaskInputContext): string {
  const hash = createHash("sha256")
  for (const file of LOCK_CANDIDATES) {
    hash.update(file)
    hash.update("\0")
    if (!context.fileSet.has(file)) {
      hash.update("m")
    } else {
      try {
        hash.update("f")
        hash.update(readFileSync(path.resolve(context.root, file)))
      } catch {
        hash.update("m")
      }
    }
    hash.update("\0")
  }
  return hash.digest("hex")
}

function packageVersion(root: string, relative: string): string {
  try {
    const parsed = JSON.parse(readFileSync(path.join(root, relative), "utf8")) as { version?: unknown }
    return typeof parsed.version === "string" ? parsed.version : "unversioned"
  } catch {
    return "missing"
  }
}

function toolchainDigest(context: TaskInputContext): string {
  const hash = createHash("sha256")
  hash.update(JSON.stringify({
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    modules: process.versions.modules,
  }))
  hash.update("\0")
  for (const location of TOOLCHAIN_LOCATIONS) {
    for (const name of TOOLCHAIN_PACKAGES) {
      hash.update(`${location}/${name}`)
      hash.update("\0")
      hash.update(packageVersion(context.root, `${location}/${name}/package.json`))
      hash.update("\0")
    }
  }
  return hash.digest("hex")
}

function environmentDigest(facet: Facet, env: NodeJS.ProcessEnv): string {
  const keys = declaredEnvironmentKeys(facet)
  const values = keys.map((key) => [key, env[key] ?? null] as const)
  return sha256Text(JSON.stringify(values))
}

export interface TaskScope {
  readonly facet: Facet
  readonly identity: CacheIdentity
  readonly files: readonly string[]
  readonly uncertainty?: string
  readonly context: TaskInputContext
}

export interface TaskScopeOptions {
  readonly args?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
}

function analyzeFacet(context: TaskInputContext, facet: Facet): FacetAnalysis {
  const cached = context.analyses.get(facet)
  if (cached !== undefined) return cached
  let scope: CacheScope = "task"
  let inputFiles: readonly string[]
  let uncertainty: string | undefined
  if (context.changesFallback !== undefined) {
    scope = "repository"
    uncertainty = `full invalidation: ${context.changesFallback.kind} (${context.changesFallback.reason})`
    inputFiles = context.files
  } else {
    const declared = inputsForFacet(context, facet)
    if (declared.uncertainty !== undefined) {
      scope = "repository"
      uncertainty = `full invalidation: ${declared.uncertainty}`
      inputFiles = context.files
    } else {
      inputFiles = [...declared.files].sort((left, right) => left.localeCompare(right))
    }
  }
  const analysis: FacetAnalysis = {
    scope,
    inputs: inputFiles,
    inputDigest: scope === "repository" ? context.snapshotContent : digestFiles(context.root, inputFiles),
    configDigest: digestFiles(context.root, configurationFiles(context, facet)),
    locks: lockDigest(context),
    ...(uncertainty !== undefined ? { uncertainty } : {}),
  }
  context.analyses.set(facet, analysis)
  return analysis
}

/** Computes the verified cache identity of one facet on the context's tree snapshot. */
export function taskScope(context: TaskInputContext, facet: Facet, options: TaskScopeOptions = {}): TaskScope {
  const env = options.env ?? process.env
  const args = options.args ?? []
  const command = canonicalCommand(facet, args)
  const analysis = analyzeFacet(context, facet)
  const identity: CacheIdentity = {
    task: facet,
    command,
    scope: analysis.scope,
    inputs: analysis.inputDigest,
    configuration: analysis.configDigest,
    toolchain: toolchainDigest(context),
    locks: analysis.locks,
    environment: environmentDigest(facet, env),
  }
  return {
    facet,
    identity,
    files: analysis.inputs,
    ...(analysis.uncertainty !== undefined ? { uncertainty: analysis.uncertainty } : {}),
    context,
  }
}

export interface LookupTaskFacetOptions extends TaskScopeOptions {
  readonly root: string
  readonly facet: Facet
  readonly context: TaskInputContext
  readonly now?: number
  readonly expectedUid?: number | null
}

function nodeAllSyntheticEntry(facet: Facet, identity: CacheIdentity, entries: readonly CheckCacheEntry[]): CheckCacheEntry {
  const durationMs = entries.reduce((sum, entry) => sum + entry.durationMs, 0)
  const createdAt = entries.map((entry) => entry.createdAt).sort((left, right) => left.localeCompare(right))[0]!
  return {
    version: 2,
    key: cacheKey(identity, facet),
    facet,
    identity,
    outcome: "passed",
    createdAt,
    durationMs,
    outputTail: entries.map((entry) => entry.outputTail).join("\n").slice(-OUTPUT_TAIL_LIMIT),
  }
}

/** Looks up a green facet, preserving the documented full-suite/shard satisfaction rules. */
export function lookupTaskFacet(options: LookupTaskFacetOptions): CheckCacheHit | undefined {
  const env = options.env ?? process.env
  const now = options.now ?? Date.now()
  const expectedUid = options.expectedUid
  const scope = taskScope(options.context, options.facet, { args: options.args, env })
  const direct = lookupFacet({ root: options.root, facet: options.facet, identity: scope.identity, env, now, expectedUid })
  if (direct) return direct
  if (NODE_SHARD_FACETS.includes(options.facet)) {
    const all = taskScope(options.context, NODE_ALL_FACET, { env })
    const hit = lookupFacet({ root: options.root, facet: NODE_ALL_FACET, identity: all.identity, env, now, expectedUid })
    if (hit) return { entry: hit.entry, satisfiedBy: NODE_ALL_FACET }
  }
  if (options.facet === NODE_ALL_FACET) {
    const hits = NODE_SHARD_FACETS.map((facet) => {
      const shard = taskScope(options.context, facet, { env })
      return lookupFacet({ root: options.root, facet, identity: shard.identity, env, now, expectedUid })
    })
    if (hits.every((hit) => hit !== undefined)) {
      const entries = hits.map((hit) => hit!.entry)
      return { entry: nodeAllSyntheticEntry(options.facet, scope.identity, entries), satisfiedBy: options.facet }
    }
  }
  return undefined
}

export interface RecordTaskFacetOptions extends TaskScopeOptions {
  readonly root: string
  readonly facet: Facet
  readonly context: TaskInputContext
  readonly durationMs: number
  readonly outputTail?: string
  readonly now?: number
  readonly expectedUid?: number | null
}

/** Records a verified green facet; callers must only call this for a complete, successful, tree-stable run. */
export function recordTaskFacet(options: RecordTaskFacetOptions): boolean {
  const env = options.env ?? process.env
  const scope = taskScope(options.context, options.facet, { args: options.args, env })
  return recordFacet({
    root: options.root,
    facet: options.facet,
    identity: scope.identity,
    durationMs: options.durationMs,
    ...(options.outputTail !== undefined ? { outputTail: options.outputTail } : {}),
    env,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.expectedUid !== undefined ? { expectedUid: options.expectedUid } : {}),
  })
}


