import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { parse } from "jsonc-parser"
import { exec, resolveExecutable, shell } from "../../adapters/exec.ts"
import { githubOriginSlug } from "../../../presets/github/forge.ts"
import { createTracker, isBundledPreset, resolveAdapter, type ResolvedAdapter } from "../../adapters/registry.ts"
import type { ToolCaller } from "../../adapters/invokers.ts"
import { ConfigError, defaultUserConfigPath, loadConfig, type ConfigIssue, type DevRoverConfig } from "../../config/index.ts"
import { isPlainObject } from "../../config/jsonc.ts"
import { redactSensitiveText } from "../../config/redact.ts"
import { originOf } from "../../repos/index.ts"
import { loadTemplates } from "../../template/index.ts"
import { buildDiscoverySnapshot, type BuildSnapshotOptions } from "../discovery.ts"
import { redactIssueMessage, readConfigProvenance } from "../config-provenance.ts"
import { ConfigEditService } from "../config-edit-service.ts"
import type { DiscoverySnapshot } from "../../ui/contracts/discovery.ts"
import type {
  ConnectionTestRequest,
  ConnectionTestResult,
  ConnectionTestStatus,
  IntegrationCatalog,
  IntegrationPort,
} from "../../ui/contracts/integrations.ts"
import { ProjectsRegistryStore } from "../../ui/server/registry.ts"
import type { UiHost } from "../../ui/server/host.ts"
import { buildIntegrationCatalog, configuredAdapterPackages } from "./catalog.ts"
import { adapterRequirements } from "./requirements.ts"
import { safeTrackerTest } from "./safe-tracker.ts"
import { validateIntegrationConfiguration } from "./validate.ts"

export interface GhAuthStatus {
  readonly ok: boolean
  readonly missing?: boolean
  readonly detail?: string
}

export type GhAuthProbe = (cwd: string) => Promise<GhAuthStatus>

export interface IntegrationServiceOptions {
  readonly registryPath: string
  readonly env?: Record<string, string | undefined>
  readonly home?: string
  readonly userConfigPath?: string
  readonly now?: () => number
  readonly configEdits?: ConfigEditService
  /** Test seam: MCP tools used by safe jira/github-issues tracker fetch tests. */
  readonly toolCaller?: ToolCaller
  /** Test seam: replaces the fixed `gh auth status --hostname github.com` call. */
  readonly ghAuthStatus?: GhAuthProbe
}

export type IntegrationCatalogOutcome =
  | { readonly kind: "catalog"; readonly catalog: IntegrationCatalog }
  | { readonly kind: "unknown-project" }
  | { readonly kind: "project-unavailable" }

export type ConnectionTestOutcome =
  | { readonly kind: "result"; readonly result: ConnectionTestResult }
  | { readonly kind: "unknown-project" }
  | { readonly kind: "project-unavailable" }
  | { readonly kind: "request-invalid"; readonly message: string; readonly path: string }

interface ProjectEntryLike {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly kind: "single" | "hub"
}

interface TestContext {
  readonly projectDir: string
  readonly repoDir?: string
  readonly fileContents: ReadonlyMap<string, string>
  readonly host: UiHost
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function usableDirectory(dir: string): boolean {
  try {
    return existsSync(dir) && statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function result(
  port: IntegrationPort,
  adapter: string,
  status: ConnectionTestStatus,
  message: string,
  guidance?: string,
  details?: readonly string[],
): ConnectionTestResult {
  return {
    port,
    adapter: adapter.length > 0 ? adapter : "unknown",
    status,
    message,
    ...(guidance !== undefined ? { guidance } : {}),
    ...(details && details.length > 0 ? { details: [...details] } : {}),
  }
}

function redactResult(entry: ConnectionTestResult, substitutions: readonly string[]): ConnectionTestResult {
  const redact = (text: string) => redactSensitiveText(text, substitutions)
  return {
    ...entry,
    adapter: redact(entry.adapter),
    message: redact(entry.message),
    ...(entry.guidance !== undefined ? { guidance: redact(entry.guidance) } : {}),
    ...(entry.details !== undefined ? { details: entry.details.map(redact) } : {}),
  }
}

function rawAdapterOf(projectDir: string, fileContents: ReadonlyMap<string, string>, port: IntegrationPort): string {
  const file = path.join(projectDir, ".dev-rover", "config.jsonc")
  const text = fileContents.get(file) ?? (existsSync(file) ? readFileSync(file, "utf8") : undefined)
  if (text === undefined) return "unknown"
  try {
    const parsed = parse(text, [], { allowTrailingComma: true, disallowComments: false }) as unknown
    if (!isPlainObject(parsed)) return "unknown"
    const section = parsed[port]
    if (!isPlainObject(section) || typeof section.adapter !== "string") return "unknown"
    return section.adapter.length > 0 ? section.adapter : "unknown"
  } catch {
    return "unknown"
  }
}

function invalidConfigDetails(issues: readonly ConfigIssue[], substitutions: readonly string[]): string[] {
  return issues.map((entry) => {
    const message = redactSensitiveText(redactIssueMessage(entry, substitutions), substitutions)
    return entry.path ? `${entry.path}: ${message}` : message
  })
}

function trackerTestKind(resolved: ResolvedAdapter, config: DevRoverConfig): "tracker-fetch" | "mcp" | "none" {
  const safe = safeTrackerTest("tracker", resolved, config.tracker.options)
  if (safe.allowed) return "tracker-fetch"
  return adapterRequirements("tracker", resolved).mcpBacked ? "mcp" : "none"
}

function forgeTestKind(resolved: ResolvedAdapter): "github-forge" | "mcp" | "none" {
  if (resolved.base === "none") return "none"
  if (isBundledPreset(resolved, "github")) return "github-forge"
  return resolved.base === "mcp" ? "mcp" : "none"
}

function testKindFor(port: IntegrationPort, resolved: ResolvedAdapter, config: DevRoverConfig):
  "tracker-fetch" | "mcp" | "github-forge" | "release-skill" | "none" {
  if (port === "tracker") return trackerTestKind(resolved, config)
  if (port === "forge") return forgeTestKind(resolved)
  if (port === "release" && resolved.base === "skill") return "release-skill"
  return resolved.base === "mcp" ? "mcp" : "none"
}

const GH_AUTH_ARGS = ["auth", "status", "--hostname", "github.com"] as const
/** Fixed timeout of the GitHub CLI auth probe, in milliseconds. */
export const GH_AUTH_TIMEOUT_MS = 15_000

/**
 * Runs the fixed `gh auth status --hostname github.com` probe with prompts disabled. On Windows a
 * `.cmd`/`.bat` shim resolved from PATH runs through cmd.exe because batch files cannot be spawned
 * directly; an installed `gh.exe` is spawned as is.
 */
export async function defaultGhAuthProbe(cwd: string, timeoutMs = GH_AUTH_TIMEOUT_MS): Promise<GhAuthStatus> {
  const command = resolveExecutable("gh")
  const options = { cwd, timeout: timeoutMs, env: { GH_PROMPT_DISABLED: "1" } }
  try {
    const answer = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command)
      ? await shell(`"${command}" ${GH_AUTH_ARGS.join(" ")}`, options)
      : await exec(command, [...GH_AUTH_ARGS], options)
    if (answer.cleanupFailed) return { ok: false, detail: answer.cleanupDiagnostic ?? "containment cleanup failed" }
    if (answer.code === 0) return { ok: true }
    const detail = answer.killed === "timeout" ? "gh auth status timed out" : (answer.stderr || answer.stdout).trim()
    return { ok: false, ...(detail.length > 0 ? { detail } : {}) }
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return { ok: false, missing: true }
    return { ok: false, detail: errorMessage(error) }
  }
}

/**
 * Read-only integration services for the Connect screen: the shared server catalog and safe
 * connection tests of an unsaved config-edit candidate draft. No test writes files, executes user
 * commands, modules, hooks or release operations, or calls a mutating tracker/forge/CI operation.
 */
export class IntegrationService {
  private readonly store: ProjectsRegistryStore
  private readonly env: Record<string, string | undefined>
  private readonly home: string | undefined
  private readonly userConfigPath: string | undefined
  private readonly now: (() => number) | undefined
  private readonly configEdits: ConfigEditService
  private readonly toolCaller: ToolCaller | undefined
  private readonly ghAuthStatus: GhAuthProbe

  constructor(options: IntegrationServiceOptions) {
    this.store = new ProjectsRegistryStore({ filePath: options.registryPath })
    this.env = options.env ?? process.env
    this.home = options.home
    this.userConfigPath = options.userConfigPath
    this.now = options.now
    this.toolCaller = options.toolCaller
    this.ghAuthStatus = options.ghAuthStatus ?? defaultGhAuthProbe
    this.configEdits = options.configEdits ?? new ConfigEditService({
      registryPath: options.registryPath,
      env: this.env,
      ...(this.home !== undefined ? { home: this.home } : {}),
      ...(this.userConfigPath !== undefined ? { userConfigPath: this.userConfigPath } : {}),
    })
  }

  async catalog(projectId: string): Promise<IntegrationCatalogOutcome> {
    const project = await this.project(projectId)
    if (project.kind !== "project") return project
    const projectDir = project.entry.path
    const resolution = readConfigProvenance({
      projectDir,
      env: this.env,
      userConfigPath: this.resolvedUserConfigPath(),
    })
    const packages = resolution.kind !== "invalid" && Array.isArray((resolution.effective as { adapters?: unknown }).adapters)
      ? ((resolution.effective as { adapters?: unknown[] }).adapters ?? []).filter((entry): entry is string => typeof entry === "string")
      : configuredAdapterPackages(projectDir)
    return { kind: "catalog", catalog: buildIntegrationCatalog(projectDir, packages) }
  }

  async testConnection(projectId: string, request: ConnectionTestRequest, host: UiHost): Promise<ConnectionTestOutcome> {
    const project = await this.project(projectId)
    if (project.kind !== "project") return project
    const candidate = await this.configEdits.candidate(projectId, undefined, request.draft)
    if (candidate.kind === "request-invalid") return candidate
    if (candidate.kind === "unknown-project" || candidate.kind === "project-unavailable") return candidate
    if (candidate.kind === "unsafe-repository") return { kind: "request-invalid", message: candidate.message, path: "repo" }
    if (candidate.kind === "unknown-repository") return { kind: "unknown-project" }
    return {
      kind: "result",
      result: await this.runTest({
        projectDir: candidate.projectDir,
        ...(candidate.repoDir !== undefined ? { repoDir: candidate.repoDir } : {}),
        fileContents: candidate.fileContents,
        host,
      }, request),
    }
  }

  private resolvedUserConfigPath(): string {
    return this.userConfigPath ?? defaultUserConfigPath(this.env, this.home)
  }

  private async project(projectId: string): Promise<{ kind: "project"; entry: ProjectEntryLike } | { kind: "unknown-project" | "project-unavailable" }> {
    const registry = await this.store.read()
    const entry = registry.projects.find((candidate) => candidate.id === projectId) as ProjectEntryLike | undefined
    if (!entry) return { kind: "unknown-project" }
    if (!usableDirectory(entry.path)) return { kind: "project-unavailable" }
    return { kind: "project", entry }
  }

  private async runTest(context: TestContext, request: ConnectionTestRequest): Promise<ConnectionTestResult> {
    const { projectDir, fileContents } = context
    const rawAdapter = rawAdapterOf(projectDir, fileContents, request.port)
    const substitutions = new Set<string>()
    const onSubstitution = (value: string) => { if (value) substitutions.add(value) }
    let config: DevRoverConfig
    try {
      config = loadConfig({
        projectDir,
        ...(context.repoDir !== undefined ? { repoDir: context.repoDir } : {}),
        env: this.env,
        userConfigPath: this.resolvedUserConfigPath(),
        fileContents,
        onSubstitution,
      }).config
    } catch (error) {
      const issues = error instanceof ConfigError ? error.issues : [{ source: ".dev-rover/config.jsonc", message: errorMessage(error) }]
      return redactResult(result(
        request.port, rawAdapter, "invalid-config",
        "The candidate configuration is invalid.",
        "Fix the highlighted settings and try the connection test again.",
        invalidConfigDetails(issues, [...substitutions]),
      ), [...substitutions])
    }
    const integrationIssues = validateIntegrationConfiguration(
      config,
      projectDir,
      ".dev-rover/config.jsonc",
      substitutions,
      this.env,
      onSubstitution,
    )
    if (integrationIssues.length > 0) {
      const secrets = [...substitutions]
      return redactResult(result(
        request.port, rawAdapter, "invalid-config",
        "The candidate configuration is invalid.",
        "Fix the highlighted settings and try the connection test again.",
        invalidConfigDetails(integrationIssues, secrets),
      ), secrets)
    }
    let resolved: ResolvedAdapter
    try {
      resolved = resolveAdapter(request.port, config[request.port], {
        projectDir,
        packages: config.adapters,
        env: this.env,
        onSubstitution,
      })
    } catch (error) {
      const secrets = [...substitutions]
      return redactResult(result(
        request.port, rawAdapter, "invalid-config",
        "The adapter could not be resolved for the candidate configuration.",
        "Fix the adapter and its options, then try the connection test again.",
        [redactSensitiveText(errorMessage(error), secrets)],
      ), secrets)
    }
    const testContext: TestContext = context
    const kind = testKindFor(request.port, resolved, config)
    let outcome: ConnectionTestResult
    switch (kind) {
      case "tracker-fetch": outcome = await this.trackerFetchTest(resolved, config, testContext, request.trackerWorkItemId); break
      case "mcp": outcome = await this.mcpTest(request.port, resolved, testContext); break
      case "github-forge": outcome = await this.githubForgeTest(resolved, testContext); break
      case "release-skill": outcome = await this.releaseSkillTest(resolved, testContext); break
      default:
        outcome = result(
          request.port, resolved.name, "unsupported-live-test",
          `Configuration for "${resolved.name}" is valid. No safe live test is available for this adapter.`,
          "Save the configuration when ready, or choose an adapter with a safe live test.",
        )
    }
    return redactResult(outcome, [...substitutions])
  }

  private async snapshot(context: TestContext): Promise<{ ok: true; snapshot: DiscoverySnapshot } | { ok: false; message: string; guidance: string }> {
    const options: BuildSnapshotOptions = {
      env: this.env,
      userConfigPath: this.resolvedUserConfigPath(),
      ...(this.home !== undefined ? { home: this.home } : {}),
      ...(this.now !== undefined ? { now: this.now } : {}),
    }
    try {
      return { ok: true, snapshot: await buildDiscoverySnapshot(context.projectDir, context.host, options) }
    } catch (error) {
      return {
        ok: false,
        message: `Environment discovery could not be read: ${errorMessage(error)}`,
        guidance: "Check OpenCode's environment configuration or refresh discovery, then try again.",
      }
    }
  }

  private async mcpTest(port: IntegrationPort, resolved: ResolvedAdapter, context: TestContext): Promise<ConnectionTestResult> {
    const requirements = adapterRequirements(port, resolved)
    const server = requirements.server ?? ""
    if (server.length === 0) {
      return result(port, resolved.name, "invalid-config", `The adapter "${resolved.name}" needs options.server to name the MCP server.`, "Set the MCP server option and try again.")
    }
    const discovery = await this.snapshot(context)
    if (!discovery.ok) return result(port, resolved.name, "discovery-unavailable", discovery.message, discovery.guidance)
    const section = discovery.snapshot.sections.mcp
    if (section.status !== "ok") {
      return result(
        port, resolved.name, "discovery-unavailable",
        section.detail ? `MCP server discovery is unavailable: ${section.detail}` : "MCP server discovery is unavailable in this host.",
        section.guidance ?? "Check the MCP servers in OpenCode (/mcps), then refresh discovery and try again.",
      )
    }
    const item = section.items.find((entry) => entry.name === server)
    if (!item) {
      return result(
        port, resolved.name, "missing-mcp",
        `MCP server "${server}" is not configured in OpenCode.`,
        `Add or enable the MCP server named "${server}" in OpenCode, or change options.server, then refresh discovery and try again.`,
      )
    }
    const suffix = item.error ? `: ${item.error}` : "."
    if (item.status === "auth_required") {
      return result(
        port, resolved.name, "auth",
        `MCP server "${server}" requires sign-in${suffix}`,
        `Sign in to "${server}" in OpenCode (/mcps), then refresh discovery and try again.`,
      )
    }
    if (item.status !== "connected") {
      return result(
        port, resolved.name, "missing-mcp",
        `MCP server "${server}" is ${item.status}${suffix}`,
        `Check "${server}" in OpenCode (/mcps) and connect it, then refresh discovery and try again.`,
      )
    }
    const missing = requirements.requiredTools.filter((tool) => !item.tools.includes(tool))
    if (missing.length > 0) {
      return result(
        port, resolved.name, "missing-tools",
        `MCP server "${server}" is missing required tools: ${missing.join(", ")}.`,
        `Enable the missing tools on "${server}" in OpenCode (/mcps), then refresh discovery and try again.`,
        missing,
      )
    }
    const connected = requirements.requiredTools.length > 0
      ? `MCP server "${server}" is connected and offers all ${requirements.requiredTools.length} required tools.`
      : `MCP server "${server}" is connected.`
    return result(port, resolved.name, "success", connected)
  }

  private toolsFor(host: UiHost): ToolCaller | undefined {
    if (this.toolCaller) return this.toolCaller
    const call = host.callMcpTool
    if (typeof call !== "function") return undefined
    return {
      call: (server, tool, args) => call.call(host, server, tool, args),
      tools: async (server) => {
        if (typeof host.listMcpTools !== "function") return []
        const map = await host.listMcpTools()
        return [...(map[server] ?? [])]
      },
    }
  }

  private async trackerFetchTest(resolved: ResolvedAdapter, config: DevRoverConfig, context: TestContext, workItemId: string | undefined): Promise<ConnectionTestResult> {
    const requirements = adapterRequirements("tracker", resolved)
    if (requirements.mcpBacked) {
      const mcp = await this.mcpTest("tracker", resolved, context)
      if (mcp.status !== "success") return mcp
      if (workItemId === undefined) {
        return result(
          "tracker", resolved.name, "unsupported-live-test",
          "Configuration is valid and the MCP server is ready; no work item was fetched because no work-item ID was supplied.",
          "Enter an existing work-item ID and run the test again.",
        )
      }
    } else if (workItemId === undefined) {
      return result(
        "tracker", resolved.name, "unsupported-live-test",
        "Configuration is valid; no work item was fetched because no work-item ID was supplied.",
        "Enter an existing work-item ID and run the test again.",
      )
    }
    const tools = this.toolsFor(context.host)
    if (requirements.mcpBacked && !tools) {
      return result(
        "tracker", resolved.name, "discovery-unavailable",
        "This host cannot call MCP tools, so the tracker work item could not be fetched safely.",
        "Run the test from OpenCode where MCP tools are available, or check the work item manually.",
      )
    }
    try {
      const templates = loadTemplates(config.plan.templates, {
        projectDir: context.projectDir,
        requireAcceptanceCriteria: config.tracker.require_acceptance_criteria,
      })
      const tracker = createTracker({
        projectDir: context.projectDir,
        repoDir: () => context.repoDir ?? context.projectDir,
        templates,
        config,
        ...(tools ? { tools } : {}),
      })
      const task = await tracker.fetch(workItemId!)
      return result(
        "tracker", resolved.name, "success",
        `Read ${task.id} · ${task.title}.`,
        undefined,
        [`Status: ${task.status}`, `Acceptance criteria found: ${task.acceptanceCriteria.length}. No work item was changed.`],
      )
    } catch (error) {
      const message = errorMessage(error).replaceAll(context.projectDir, ".")
      if (/\b(?:401|403)\b|\bauth(?:entication|orization|enticated)?\b|credential|unauthori[sz]ed|forbidden|not logged in/i.test(message)) {
        return result(
          "tracker", resolved.name, "auth",
          `The tracker rejected the credentials while reading "${workItemId}".`,
          "Sign in to the MCP server in OpenCode (/mcps) or check the tracker credentials, then try again.",
          [message],
        )
      }
      return result(
        "tracker", resolved.name, "invalid-config",
        `Could not read work item "${workItemId}": ${message}`,
        "Check that the work-item ID exists and that the adapter options point at the right tracker.",
        [message],
      )
    }
  }

  private async githubForgeTest(resolved: ResolvedAdapter, context: TestContext): Promise<ConnectionTestResult> {
    const dir = context.repoDir ?? context.projectDir
    const origin = originOf(dir)
    const slug = githubOriginSlug(origin)
    if (!slug) {
      return result(
        "forge", resolved.name, "origin-mismatch",
        "The repository origin is missing or is not a GitHub.com repository.",
        "Point the repository origin at github.com (HTTPS or SSH), then test again.",
      )
    }
    let status: GhAuthStatus
    try {
      status = await this.ghAuthStatus(dir)
    } catch (error) {
      status = { ok: false, detail: errorMessage(error) }
    }
    if (!status.ok) {
      return result(
        "forge", resolved.name, "auth",
        status.missing ? "GitHub CLI (gh) is not installed." : "GitHub CLI is not authenticated for github.com.",
        "Install the GitHub CLI and run `gh auth login --hostname github.com`, then test again.",
        status.detail ? [status.detail] : undefined,
      )
    }
    return result("forge", resolved.name, "success", `GitHub origin ${slug} is valid and gh auth status reports github.com as authenticated.`)
  }

  private async releaseSkillTest(resolved: ResolvedAdapter, context: TestContext): Promise<ConnectionTestResult> {
    const skill = typeof resolved.options.skill === "string" ? resolved.options.skill : ""
    if (skill.length === 0) {
      return result("release", resolved.name, "invalid-config", "The release skill adapter needs options.skill.", "Set the release skill name and try again.")
    }
    const discovery = await this.snapshot(context)
    if (!discovery.ok) return result("release", resolved.name, "discovery-unavailable", discovery.message, discovery.guidance)
    const section = discovery.snapshot.sections.skills
    if (section.status !== "ok") {
      return result(
        "release", resolved.name, "discovery-unavailable",
        section.detail ? `Skill discovery is unavailable: ${section.detail}` : "Skill discovery is unavailable in this host.",
        section.guidance ?? "Check OpenCode's skills configuration, then refresh discovery and try again.",
      )
    }
    const item = section.items.find((entry) => entry.id === skill)
    if (item?.installed === true) {
      return result("release", resolved.name, "success", `Release skill "${skill}" is installed.`)
    }
    return result(
      "release", resolved.name, "missing-skill",
      `Release skill "${skill}" is not installed or not reported by OpenCode.`,
      `Install the skill "${skill}" in OpenCode or choose an available skill for the release adapter, then refresh discovery and try again.`,
    )
  }
}
