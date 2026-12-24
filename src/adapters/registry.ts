import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parse } from "jsonc-parser"
import type { DevRoverConfig, PortConfig } from "../config/index.ts"
import { captureFields } from "../config/capture-fields.ts"
import { isPlainObject, readLayer } from "../config/jsonc.ts"
import type { CiPort, ForgePort, ReleasePort, TrackerPort } from "../engine/types.ts"
import type { Templates } from "../template/index.ts"
import { originOf, ownerOf, slugOf } from "../repos/index.ts"
import { OperationCi, type RepoIdentity } from "./ci-ops.ts"
import { shell } from "./exec.ts"
import { OperationForge } from "./forge-ops.ts"
import { GitLabForge } from "./gitlab-forge.ts"
import { GITHUB_ISSUES_CAPTURE_FIELDS } from "./github-issues.ts"
import { CommandInvoker, McpInvoker, type ToolCaller } from "./invokers.ts"
import { LOCAL_MD_OPTIONS, LocalMdTracker } from "./local-md.ts"
import type { Invoker } from "./operations.ts"
import { CommandRelease, OperationRelease, SkillRelease, type SkillRunner } from "./release.ts"
import { OperationTracker } from "./tracker-ops.ts"

export type Port = "tracker" | "ci" | "release" | "forge"

/** The adapters written in dev-rover's code. Every other name is a preset of one of them. */
export const BUILT_IN: Record<Port, readonly string[]> = {
  tracker: ["local-md", "mcp", "command", "script"],
  ci: ["none", "mcp", "command", "script"],
  release: ["none", "command", "skill", "mcp", "script"],
  forge: ["none", "mcp", "script"],
}

/** What a preset may extend: the generic adapters. */
export const EXTENDABLE: Record<Port, readonly string[]> = {
  tracker: ["mcp", "command", "script"],
  ci: ["mcp", "command", "script"],
  release: ["command", "skill", "mcp", "script"],
  forge: ["mcp", "script"],
}

/** Transport options every built-in adapter reads: the MCP server or the script module. */
export const ADAPTER_TRANSPORT_OPTIONS = {
  server: "server",
  module: "module",
} as const

const BUILT_IN_PRESETS = fileURLToPath(new URL("../../presets/", import.meta.url))
const GITHUB_ISSUES_MODULE = fileURLToPath(new URL("./github-issues.ts", import.meta.url))

export interface ResolvedAdapter {
  /** The name in the configuration. */
  name: string
  /** The built-in adapter that runs it. */
  base: string
  /** The preset's options with the configuration's over them. */
  options: Record<string, unknown>
  /** "built-in", or the preset file. */
  source: string
  description?: string
}

export class AdapterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AdapterError"
  }
}

/**
 * The adapter a configuration names: a built-in one, or a preset found, in order, in
 * `<project>/.dev-rover/adapters/<name>/`, in the locations listed in `adapters` (directories
 * relative to the project, or npm packages with a `presets/` folder), and in dev-rover's `presets/`.
 */
export interface AdapterResolutionEnvironment {
  readonly env?: Record<string, string | undefined>
  readonly onSubstitution?: (value: string) => void
}

export function resolveAdapter(
  port: Port,
  config: PortConfig,
  where: { projectDir: string; packages: readonly string[] } & AdapterResolutionEnvironment,
): ResolvedAdapter {
  const name = config.adapter
  const options = isPlainObject(config.options) ? config.options : {}
  if (BUILT_IN[port].includes(name)) return { name, base: name, options, source: "built-in" }
  const roots = presetRoots(where.projectDir, where.packages)
  for (const root of roots) {
    const file = path.join(root, name, "preset.jsonc")
    if (!existsSync(file)) continue
    const preset = readPreset(file, port, name, where)
    const merged = deepMerge(preset.options ?? {}, options)
    const missing = Object.keys(preset.options ?? {}).filter((key) => preset.options![key] === null && (merged[key] === null || merged[key] === undefined))
    if (missing.length > 0) {
      const fields = missing.map((key) => `options.${key}`).join(", ")
      throw new AdapterError(`${port} adapter "${name}" needs ${fields} in the configuration (preset ${file})`)
    }
    if (preset.extends === "script" && typeof merged.module === "string" && preset.options?.module === merged.module) {
      merged.module = path.resolve(path.dirname(file), merged.module)
    }
    return { name, base: preset.extends, options: merged, source: file, ...(preset.description ? { description: preset.description } : {}) }
  }
  throw new AdapterError(`${port} adapter "${name}" not found: it is not built in (${BUILT_IN[port].join(", ")}) and no ${name}/preset.jsonc is in ${roots.join(", ")}`)
}

/** One configured adapter preset location, resolved to its preset root directory. */
export function resolvePresetLocation(projectDir: string, entry: string): string {
  if (entry.startsWith(".") || path.isAbsolute(entry)) return path.resolve(projectDir, entry)
  try {
    const manifest = createRequire(path.join(projectDir, "package.json")).resolve(`${entry}/package.json`)
    return path.join(path.dirname(manifest), "presets")
  } catch {
    throw new AdapterError(`adapters: the npm package "${entry}" is not installed in ${projectDir}`)
  }
}

export function presetRoots(projectDir: string, packages: readonly string[]): string[] {
  const roots = [path.join(projectDir, ".dev-rover", "adapters")]
  for (const entry of packages) roots.push(resolvePresetLocation(projectDir, entry))
  roots.push(BUILT_IN_PRESETS)
  return roots
}

/** Directory holding dev-rover's bundled presets. */
export function bundledPresetsDir(): string {
  return BUILT_IN_PRESETS
}

/** File of one bundled preset; a custom preset with the same name has another path. */
export function bundledPresetFile(name: string): string {
  return path.join(BUILT_IN_PRESETS, name, "preset.jsonc")
}

/** Whether a resolved adapter is the bundled preset of that exact name. */
export function isBundledPreset(resolved: ResolvedAdapter, name: string): boolean {
  return resolved.name === name && resolved.source === bundledPresetFile(name)
}

/** Whether a resolved tracker adapter is the bundled GitHub Issues script adapter. */
export function isGithubIssuesAdapter(port: Port, resolved: ResolvedAdapter): boolean {
  return port === "tracker" && resolved.base === "script" && sameModule(resolved.options.module, GITHUB_ISSUES_MODULE)
}

/**
 * Whether a preset's `options.module` names the given adapter module. The sources and the build
 * (`dist/`) name the same file with a different extension.
 */
export function sameModule(configured: unknown, module: string): boolean {
  const stem = (file: string) => file.replace(/\.(?:ts|js|mjs|cjs)$/, "")
  return typeof configured === "string" && stem(configured) === stem(module)
}

export interface Preset {
  port: Port
  extends: string
  description?: string
  options?: Record<string, unknown>
}

/** Reads and validates one preset.jsonc file with substitutions; used by adapter resolution. */
export function readPresetFile(file: string, port: Port, name: string, environment: AdapterResolutionEnvironment = {}): Preset {
  return readPreset(file, port, name, environment)
}

/**
 * Reads and validates one preset.jsonc without resolving `{env:}` or `{file:}` substitutions, so the
 * integration catalog can list preset defaults and descriptions without ever touching secret values.
 */
export function readRawPresetFile(file: string, port: Port, name: string): Preset {
  const raw = parse(readFileSync(file, "utf8"), [], { allowTrailingComma: true, disallowComments: false }) as unknown
  if (!isPlainObject(raw)) throw new AdapterError(`preset ${file}: the file must contain a JSON object`)
  return validatePreset(raw, file, port, name)
}

function readPreset(file: string, port: Port, name: string, environment: AdapterResolutionEnvironment = {}): Preset {
  const context = {
    env: environment.env ?? process.env,
    issues: [] as Array<{ message: string }>,
    warnings: [] as string[],
    ...(environment.onSubstitution ? { onSubstitution: environment.onSubstitution } : {}),
  }
  const value = readLayer(file, file, context as never)
  if (!value) throw new AdapterError(`preset ${file}: ${context.issues.map((i) => i.message).join("; ") || "unreadable"}`)
  return validatePreset(value, file, port, name)
}

function validatePreset(value: Record<string, unknown>, file: string, port: Port, name: string): Preset {
  const problems: string[] = []
  if (value.port !== port) problems.push(`"port" is ${JSON.stringify(value.port)}, but "${name}" is configured as a ${port} adapter`)
  if (typeof value.extends !== "string" || !EXTENDABLE[port].includes(value.extends)) problems.push(`"extends" must be one of: ${EXTENDABLE[port].join(", ")}`)
  if (value.options !== undefined && !isPlainObject(value.options)) problems.push(`"options" must be an object`)
  const unknown = Object.keys(value).filter((key) => !["$schema", "port", "extends", "description", "options"].includes(key))
  if (unknown.length > 0) problems.push(`unknown keys: ${unknown.join(", ")}`)
  if (problems.length > 0) throw new AdapterError(`preset ${file}: ${problems.join("; ")}`)
  return value as unknown as Preset
}

/** Objects merge by key, the second over the first; anything else replaces. */
function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(over)) {
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? deepMerge(out[key] as Record<string, unknown>, value) : value
  }
  return out
}

// ── creating the adapters ─────────────────────────────────────────────────

export interface AdapterContext {
  projectDir: string
  repoDir: (repo: string) => string
  templates: Templates
  config: DevRoverConfig
  signal?: AbortSignal
  /** The MCP tools of OpenCode; absent outside the plugin. */
  tools?: ToolCaller
  /** Sessions for the "skill" release adapter; absent outside a run. */
  skillRunner?: SkillRunner
}

export function createTracker(context: AdapterContext): TrackerPort {
  const resolved = resolveAdapter("tracker", context.config.tracker, { projectDir: context.projectDir, packages: context.config.adapters })
  return withCaptureDefaults(trackerFor(resolved, context), resolved)
}

/**
 * Fills every declared capture default the creation leaves out, so a default reaches `explore` and
 * its containers too, not only the capture form. An explicit value always wins; capture keeps its
 * own application so the default still shows in the approval summary.
 */
function withCaptureDefaults(port: TrackerPort, resolved: ResolvedAdapter): TrackerPort {
  const defaults: Record<string, string> = {}
  for (const field of captureFields(resolved.options, resolved.name)) if (field.default) defaults[field.key] = field.default
  if (Object.keys(defaults).length === 0) return port
  const normalizeDescription = port.normalizeDescription?.bind(port)
  return {
    ...(port.descriptionFormat ? { descriptionFormat: port.descriptionFormat } : {}),
    fetch: (id) => port.fetch(id),
    children: (id) => port.children(id),
    create: (input) => {
      const filled = { ...input }
      for (const [key, value] of Object.entries(defaults)) if (filled[key] === undefined) filled[key] = value
      return port.create(filled)
    },
    ...(normalizeDescription ? { normalizeDescription } : {}),
    update: (id, input) => port.update(id, input),
    link: (from, to, kind) => port.link(from, to, kind),
    transition: (id, state) => port.transition(id, state),
    comment: (id, marker, body, data) => port.comment(id, marker, body, data),
    markers: (id) => port.markers(id),
  }
}

/** The port the configured adapter builds, before the capture defaults wrap it. */
function trackerFor(resolved: ResolvedAdapter, context: AdapterContext): TrackerPort {
  const { options } = resolved
  switch (resolved.base) {
    case "local-md": {
      const fields = captureFields(options, resolved.name)
      if (fields.length > 0) {
        throw new AdapterError(`tracker adapter "${resolved.name}": options.capture.fields is not supported: Markdown work items have no sprint or assignee to place them with`)
      }
      return new LocalMdTracker({
        dir: path.resolve(context.projectDir, typeof options[LOCAL_MD_OPTIONS.dir] === "string" ? options[LOCAL_MD_OPTIONS.dir] as string : "tasks"),
        prefix: typeof options[LOCAL_MD_OPTIONS.prefix] === "string" ? options[LOCAL_MD_OPTIONS.prefix] as string : "DR",
        templates: context.templates,
        ...(typeof options[LOCAL_MD_OPTIONS.initialStatus] === "string" ? { initialStatus: options[LOCAL_MD_OPTIONS.initialStatus] as string } : {}),
      })
    }
    case "script": {
      assertScriptCaptureFields(resolved)
      return lazyPort<TrackerPort>(resolved, context, ["fetch", "children", "create", "update", "normalizeDescription", "link", "transition", "comment", "markers"], ["normalizeDescription"])
    }
    default:
      return new OperationTracker({ adapter: resolved.name, options, invoker: invokerFor(resolved, context, context.projectDir), templates: context.templates, states: context.config.tracker.states })
  }
}

/**
 * A script adapter consumes its own capture keys; one it does not consume would be asked and then
 * dropped. The built-in GitHub Issues module is known here, so a wrong declaration fails at load.
 */
function assertScriptCaptureFields(resolved: ResolvedAdapter): void {
  if (!sameModule(resolved.options.module, fileURLToPath(new URL("./github-issues.ts", import.meta.url)))) return
  const unknown = captureFields(resolved.options, resolved.name)
    .find((field) => !(GITHUB_ISSUES_CAPTURE_FIELDS as readonly string[]).includes(field.key))
  if (unknown) {
    throw new AdapterError(`tracker adapter "${resolved.name}": capture field "${unknown.key}" is not supported: GitHub Issues consumes only ${GITHUB_ISSUES_CAPTURE_FIELDS.join(", ")}`)
  }
}

/** The CI of one repository, with its repo.jsonc options over the project's. Undefined for "none". */
export function createCi(context: AdapterContext, repoConfig: DevRoverConfig, repoDir: string, clock?: ConstructorParameters<typeof OperationCi>[0]["clock"]): CiPort | undefined {
  const resolved = resolveAdapter("ci", repoConfig.ci, { projectDir: context.projectDir, packages: context.config.adapters })
  switch (resolved.base) {
    case "none":
      return undefined
    case "script":
      return lazyPort<CiPort>(resolved, context, ["waitFor"])
    default:
      return new OperationCi({
        adapter: resolved.name, options: resolved.options, invoker: invokerFor(resolved, context, repoDir), identity: identityOf(repoDir),
        queueTimeout: repoConfig.run.ci.queue_timeout, runTimeout: repoConfig.run.ci.run_timeout,
        ...(clock ? { clock } : {}), ...(context.signal ? { signal: context.signal } : {}),
      })
  }
}

export function createRelease(context: AdapterContext, repoConfig: DevRoverConfig): ReleasePort | undefined {
  const resolved = resolveAdapter("release", repoConfig.release, { projectDir: context.projectDir, packages: context.config.adapters })
  switch (resolved.base) {
    case "none":
      return undefined
    case "command":
      return new CommandRelease(resolved.options, context.repoDir, context.signal)
    case "skill":
      return new SkillRelease(resolved.options, context.skillRunner, context.repoDir)
    case "script":
      return lazyPort<ReleasePort>(resolved, context, ["check", "preview", "publish"])
    default:
      return new OperationRelease({ adapter: resolved.name, options: resolved.options, invoker: invokerFor(resolved, context, context.projectDir), repoDir: context.repoDir })
  }
}

export function createForge(context: AdapterContext, config: DevRoverConfig, repoDir: string): ForgePort | undefined {
  const resolved = resolveAdapter("forge", config.forge, { projectDir: context.projectDir, packages: context.config.adapters })
  if (resolved.base === "none") return undefined
  const scoped = { ...context, projectDir: repoDir }
  if (resolved.base === "mcp") {
    // The GitLab preset needs semantics the generic operation map cannot express: one submit_review
    // call, an approval separate from the merge request state and a compound request-changes. Its
    // operation map still declares the capabilities, so the menu and doctor read it like any other.
    if (resolved.name === "gitlab") {
      return new GitLabForge({
        adapter: resolved.name, options: resolved.options, invoker: invokerFor(resolved, context, repoDir), repoDir,
      })
    }
    return new OperationForge({
      adapter: resolved.name, options: resolved.options, invoker: invokerFor(resolved, context, repoDir),
      repoDir, mergeStrategy: config.vcs.merge.strategy,
    })
  }
  // A module configured directly uses the project-relative path; a module shipped in a preset is absolute.
  const module = resolved.options[ADAPTER_TRANSPORT_OPTIONS.module]
  if (typeof module !== "string" || !module) throw new AdapterError(`forge adapter "${resolved.name}" needs options.module`)
  return lazyPort<ForgePort>(
    { ...resolved, options: { ...resolved.options, module: path.resolve(context.projectDir, module) } },
    scoped,
    ["actions", "open", "read", "pull", "verdict", "publishReview", "conversation", "reply"],
    ["pull", "publishReview", "conversation", "reply"],
  )
}

/** The owner and name the `origin` of a repository gives: `{owner}` and `{repo}` of a pipeline rule. */
function identityOf(repoDir: string): RepoIdentity {
  const origin = originOf(repoDir)
  if (!origin) return {}
  const owner = ownerOf(origin)
  const repo = slugOf(origin)
  return { ...(owner ? { owner } : {}), ...(repo ? { repo } : {}) }
}

function invokerFor(resolved: ResolvedAdapter, context: AdapterContext, cwd: string): Invoker {
  if (resolved.base === "mcp") {
    const server = resolved.options[ADAPTER_TRANSPORT_OPTIONS.server]
    if (typeof server !== "string" || !server) {
      throw new AdapterError(`adapter "${resolved.name}": options.server must name the MCP server configured in OpenCode`)
    }
    return new McpInvoker(context.tools, server)
  }
  return new CommandInvoker(cwd, context.signal)
}

/** What a script adapter's module receives, with its options. */
export interface ScriptContext {
  projectDir: string
  templates: Templates
  /** Calls a tool of an MCP server configured in OpenCode. */
  callTool?: ToolCaller["call"]
  shell: typeof shell
  signal?: AbortSignal
}

/**
 * A "script" adapter: a module (TypeScript or JavaScript) whose default export builds the port from
 * its options: `export default function (options, context) { return { fetch… } }`. It is loaded on
 * first use.
 */
function lazyPort<T extends object>(resolved: ResolvedAdapter, context: AdapterContext, methods: string[], optional: readonly string[] = []): T {
  const configuredModule = resolved.options[ADAPTER_TRANSPORT_OPTIONS.module]
  if (typeof configuredModule !== "string") throw new AdapterError(`adapter "${resolved.name}": options.module must be the path of the module`)
  const file = path.resolve(context.projectDir, configuredModule)
  let loaded: Promise<Record<string, unknown>> | undefined
  const load = () => (loaded ??= (async () => {
    if (!existsSync(file)) throw new AdapterError(`adapter "${resolved.name}": module ${file} does not exist`)
    const module = (await import(pathToFileURL(file).href)) as { default?: unknown }
    if (typeof module.default !== "function") throw new AdapterError(`adapter "${resolved.name}": ${file} must export a function by default`)
    const scriptContext: ScriptContext = {
      projectDir: context.projectDir, templates: context.templates, shell,
      ...(context.tools ? { callTool: context.tools.call.bind(context.tools) } : {}),
      ...(context.signal ? { signal: context.signal } : {}),
    }
    return (await (module.default as (o: unknown, c: ScriptContext) => unknown)(resolved.options, scriptContext)) as Record<string, unknown>
  })())
  const port: Record<string, unknown> = {}
  for (const method of methods) {
    port[method] = async (...args: unknown[]) => {
      const impl = await load()
      const fn = impl[method]
      if (typeof fn !== "function") {
        if (optional.includes(method)) return undefined
        if (method === "check") return undefined
        if (method === "preview") return ""
        throw new AdapterError(`adapter "${resolved.name}": ${file} does not implement ${method}`)
      }
      return (fn as (...a: unknown[]) => unknown).apply(impl, args)
    }
  }
  return port as T
}

/** The MCP tools an adapter's operations call, to check them before a run. */
export function toolsOf(resolved: ResolvedAdapter): string[] {
  const found = new Set<string>()
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk)
    else if (isPlainObject(value)) {
      if (typeof value.tool === "string") found.add(value.tool)
      Object.values(value).forEach(walk)
    }
  }
  walk(resolved.options.operations)
  return [...found]
}
