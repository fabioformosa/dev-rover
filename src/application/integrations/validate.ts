import { OperationCi } from "../../adapters/ci-ops.ts"
import { CommandRelease, OperationRelease, SkillRelease } from "../../adapters/release.ts"
import { OperationForge } from "../../adapters/forge-ops.ts"
import { GitLabForge } from "../../adapters/gitlab-forge.ts"
import { isGithubIssuesAdapter, resolveAdapter, type Port, type ResolvedAdapter } from "../../adapters/registry.ts"
import { OperationTracker } from "../../adapters/tracker-ops.ts"
import type { Invoker } from "../../adapters/operations.ts"
import { captureFields } from "../../config/capture-fields.ts"
import type { ConfigIssue, DevRoverConfig } from "../../config/index.ts"
import { isPlainObject } from "../../config/jsonc.ts"
import { redactSensitiveText } from "../../config/redact.ts"
import type { IntegrationAdapter } from "../../ui/contracts/integrations.ts"
import type { Templates } from "../../template/index.ts"
import { buildIntegrationCatalog, integrationConditionVisible } from "./catalog.ts"

const PORTS: readonly Port[] = ["tracker", "forge", "ci", "release"]
const OPTION_REFERENCE = /options\.([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)/g
const STUB_INVOKER: Invoker = {
  invoke: () => Promise.reject(new Error("connection validation never calls an adapter operation")),
}
const STUB_TEMPLATES = {} as Templates
const GITHUB_MERGE_METHODS = ["merge", "squash", "rebase"] as const
const GITLAB_MERGE_METHODS = ["merge", "squash"] as const

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sanitizedMessage(port: Port, error: unknown, projectDir: string): string {
  const text = errorMessage(error).replaceAll(projectDir, ".")
  return redactSensitiveText(text)
}

function issuesFromError(port: Port, error: unknown, projectDir: string, source: string): ConfigIssue[] {
  const message = sanitizedMessage(port, error, projectDir)
  const keys = [...new Set([...message.matchAll(OPTION_REFERENCE)].map((match) => match[1]!))]
  if (keys.length === 0) return [{ source, path: `${port}.adapter`, message }]
  return keys.map((key) => ({
    source,
    path: `${port}.options.${key}`,
    message: `Invalid ${port} option "${key}": ${message}`,
  }))
}

function issue(source: string, path: string, message: string): ConfigIssue {
  return { source, path, message }
}

function validateMcpServer(port: Port, resolved: ResolvedAdapter, source: string): ConfigIssue | undefined {
  const server = resolved.options.server
  if (typeof server === "string" && server.length > 0) return undefined
  return issue(source, `${port}.options.server`, `The ${port} adapter "${resolved.name}" needs options.server to name the MCP server configured in OpenCode.`)
}

function validateModule(port: Port, resolved: ResolvedAdapter, source: string): ConfigIssue | undefined {
  const module = resolved.options.module
  if (typeof module === "string" && module.length > 0) return undefined
  return issue(source, `${port}.options.module`, `The ${port} adapter "${resolved.name}" needs options.module to name its module.`)
}

function validateTracker(port: Port, resolved: ResolvedAdapter, source: string): ConfigIssue[] {
  try {
    const fields = captureFields(resolved.options, resolved.name)
    if (resolved.base === "local-md" && fields.length > 0) {
      return [issue(source, `${port}.options.capture`, `The tracker adapter "${resolved.name}" does not support options.capture.fields: Markdown work items have no sprint or assignee to place them with.`)]
    }
  } catch (error) {
    return [issue(source, `${port}.options.capture`, sanitizedMessage(port, error, "."))]
  }
  if (resolved.base === "local-md") return []
  if (resolved.base === "script") {
    const module = validateModule(port, resolved, source)
    if (module) return [module]
    if (isGithubIssuesAdapter(port, resolved)) return validateGithubIssues(port, resolved, source)
    return []
  }
  const server = resolved.base === "mcp" ? validateMcpServer(port, resolved, source) : undefined
  if (server) return [server]
  const issues: ConfigIssue[] = []
  const format = resolved.options.description_format
  if (format !== undefined && format !== "markdown" && format !== "html") {
    issues.push(issue(source, `${port}.options.description_format`, 'options.description_format must be "markdown" or "html".'))
  }
  const options = format === undefined || format === "markdown" || format === "html"
    ? resolved.options
    : { ...resolved.options, description_format: "markdown" }
  try {
    new OperationTracker({ adapter: resolved.name, options, invoker: STUB_INVOKER, templates: STUB_TEMPLATES, states: {} })
    return issues
  } catch (error) {
    return [...issues, issue(source, `${port}.options.operations`, sanitizedMessage(port, error, "."))]
  }
}

function validateGithubIssues(port: Port, resolved: ResolvedAdapter, source: string): ConfigIssue[] {
  const issues: ConfigIssue[] = []
  for (const key of ["owner", "repo", "server"]) {
    const value = resolved.options[key]
    if (typeof value !== "string" || value.length === 0) {
      issues.push(issue(source, `${port}.options.${key}`, `The GitHub Issues tracker needs options.${key}.`))
    }
  }
  const labels = resolved.options.state_labels
  const invalidLabels = !isPlainObject(labels) || Object.entries(labels).some(([key, value]) =>
    key.length === 0 || key === "done" || typeof value !== "string" || value.length === 0)
  if (invalidLabels) {
    issues.push(issue(source, `${port}.options.state_labels`, "options.state_labels must map logical states to nonempty label names, excluding done."))
  }
  return issues
}

function validateForge(port: Port, resolved: ResolvedAdapter, source: string): ConfigIssue[] {
  if (resolved.base === "none") return []
  if (resolved.base === "script") {
    if (resolved.name === "github" && resolved.source !== "built-in") return validateGithubForge(port, resolved, source)
    return [validateModule(port, resolved, source)].filter((entry): entry is ConfigIssue => entry !== undefined)
  }
  const server = validateMcpServer(port, resolved, source)
  const issues: ConfigIssue[] = server ? [server] : []
  const isGitlab = resolved.name === "gitlab"
  const allowed = isGitlab ? GITLAB_MERGE_METHODS : []
  let options = resolved.options
  if (isGitlab) {
    const method = resolved.options.merge_method
    if (method !== undefined && !(allowed as readonly unknown[]).includes(method)) {
      issues.push(issue(source, `${port}.options.merge_method`, 'options.merge_method must be "merge" or "squash".'))
      options = { ...resolved.options, merge_method: "merge" }
    }
  }
  try {
    if (isGitlab) {
      new GitLabForge({
        adapter: resolved.name, options, invoker: STUB_INVOKER, repoDir: ".",
        origin: "https://gitlab.com/placeholder/placeholder.git",
      })
    } else {
      new OperationForge({
        adapter: resolved.name, options, invoker: STUB_INVOKER, repoDir: ".",
        origin: "https://bitbucket.org/placeholder/placeholder.git",
      })
    }
  } catch (error) {
    issues.push(...issuesFromError(port, error, ".", source).map((entry) => ({ ...entry, source })))
  }
  return issues
}

function validateGithubForge(port: Port, resolved: ResolvedAdapter, source: string): ConfigIssue[] {
  const issues: ConfigIssue[] = []
  const module = validateModule(port, resolved, source)
  if (module) issues.push(module)
  const method = resolved.options.merge_method
  if (method !== undefined && !(GITHUB_MERGE_METHODS as readonly unknown[]).includes(method)) {
    issues.push(issue(source, `${port}.options.merge_method`, "options.merge_method must be one of: merge, squash, rebase."))
  }
  return issues
}

function validatePipelines(port: Port, resolved: ResolvedAdapter, source: string): ConfigIssue | undefined {
  const pipelines = resolved.options.pipelines
  if (pipelines === "triggered") return undefined
  const valid = Array.isArray(pipelines) && pipelines.length > 0 && pipelines.every((item) => typeof item === "string" && item.length > 0)
  if (valid || pipelines === undefined && !["github-actions", "jenkins"].includes(resolved.name)) return undefined
  return issue(source, `${port}.options.pipelines`, `The CI adapter "${resolved.name}" needs options.pipelines as "triggered" or a non-empty list of pipeline names.`)
}

function validateCi(port: Port, resolved: ResolvedAdapter, source: string): ConfigIssue[] {
  if (resolved.base === "none") return []
  if (resolved.base === "script") return [validateModule(port, resolved, source)].filter((entry): entry is ConfigIssue => entry !== undefined)
  const issues: ConfigIssue[] = []
  if (resolved.base === "mcp") {
    const server = validateMcpServer(port, resolved, source)
    if (server) issues.push(server)
  }
  const pipelines = validatePipelines(port, resolved, source)
  if (pipelines) issues.push(pipelines)
  const poll = resolved.options.poll
  if (poll !== undefined && (typeof poll !== "number" || !Number.isFinite(poll) || poll < 1)) {
    issues.push(issue(source, `${port}.options.poll`, "options.poll must be a number of seconds of at least 1."))
  }
  try {
    new OperationCi({
      adapter: resolved.name, options: resolved.options, invoker: STUB_INVOKER,
      queueTimeout: "10m", runTimeout: "60m",
    })
  } catch (error) {
    issues.push(...issuesFromError(port, error, ".", source).map((entry) => ({ ...entry, source })))
  }
  return issues
}

function validateRelease(port: Port, resolved: ResolvedAdapter, source: string): ConfigIssue[] {
  if (resolved.base === "none") return []
  if (resolved.base === "script") return [validateModule(port, resolved, source)].filter((entry): entry is ConfigIssue => entry !== undefined)
  try {
    if (resolved.base === "command") {
      new CommandRelease(resolved.options, () => ".")
    } else if (resolved.base === "skill") {
      new SkillRelease(resolved.options, undefined, () => ".")
    } else {
      const server = validateMcpServer(port, resolved, source)
      if (server) return [server]
      new OperationRelease({ adapter: resolved.name, options: resolved.options, invoker: STUB_INVOKER, repoDir: () => "." })
    }
    return []
  } catch (error) {
    return issuesFromError(port, error, ".", source).map((entry) => ({ ...entry, source }))
  }
}

function requiredFieldIssues(port: Port, resolved: ResolvedAdapter, adapter: IntegrationAdapter | undefined, source: string): ConfigIssue[] {
  if (!adapter) return []
  const issues: ConfigIssue[] = []
  for (const field of adapter.fields) {
    if (!field.required) continue
    if (field.conditional && !integrationConditionVisible(field.conditional, resolved.options)) continue
    const value = resolved.options[field.key]
    const empty = value === undefined || value === null || (typeof value === "string" && value.trim() === "") || (Array.isArray(value) && value.length === 0)
    if (empty) issues.push(issue(source, `${port}.${field.path}`, `${field.label} is required.`))
  }
  return issues
}

function validatePortOptions(port: Port, resolved: ResolvedAdapter, source: string): ConfigIssue[] {
  switch (port) {
    case "tracker": return validateTracker(port, resolved, source)
    case "forge": return validateForge(port, resolved, source)
    case "ci": return validateCi(port, resolved, source)
    case "release": return validateRelease(port, resolved, source)
  }
}

function validateResolvedPort(port: Port, resolved: ResolvedAdapter, adapter: IntegrationAdapter | undefined, source: string): ConfigIssue[] {
  const required = requiredFieldIssues(port, resolved, adapter, source)
  const portIssues = validatePortOptions(port, resolved, source)
  return [...required, ...portIssues].map((entry) => ({ ...entry, source }))
}

/**
 * Pure configuration checks of the four integration ports: adapter resolution, preset requirements
 * and the existing option validators. It never loads modules, runs commands or calls MCP tools.
 */
export function validateIntegrationConfiguration(
  config: DevRoverConfig,
  projectDir: string,
  source = ".dev-rover/config.jsonc",
  substitutions: Iterable<string> = [],
  env?: Record<string, string | undefined>,
  onSubstitution?: (value: string) => void,
): ConfigIssue[] {
  const issues: ConfigIssue[] = []
  const secrets = new Set<string>(substitutions)
  const collect = (value: string) => {
    if (!value) return
    secrets.add(value)
    onSubstitution?.(value)
  }
  const catalog = buildIntegrationCatalog(projectDir, config.adapters)
  for (const port of PORTS) {
    let resolved: ResolvedAdapter
    try {
      resolved = resolveAdapter(port, config[port], {
        projectDir,
        packages: config.adapters,
        ...(env ? { env } : {}),
        onSubstitution: collect,
      })
    } catch (error) {
      issues.push(...issuesFromError(port, error, projectDir, source))
      continue
    }
    const adapter = catalog.ports.find((entry) => entry.port === port)?.adapters.find((entry) => entry.name === resolved.name)
    issues.push(...validateResolvedPort(port, resolved, adapter, source))
  }
  const values = [...secrets]
  const seen = new Set<string>()
  return issues
    .filter((entry) => {
      const key = entry.path ?? entry.source
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .map((entry) => ({ ...entry, message: redactSensitiveText(entry.message, values) }))
}
