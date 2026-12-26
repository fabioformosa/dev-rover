import { GITHUB_ISSUES_TOOLS } from "../../adapters/github-issues.ts"
import { isGithubIssuesAdapter, toolsOf, type Port, type ResolvedAdapter } from "../../adapters/registry.ts"

/** The MCP server and tools one resolved adapter needs for a run or a connection test. */
export interface AdapterRequirements {
  readonly server?: string
  readonly requiredTools: string[]
  readonly githubIssues: boolean
  readonly mcpBacked: boolean
}

/**
 * Shared MCP requirements of a resolved adapter: doctor, discovery prerequisites and Connect
 * connection tests read the same server option and tool list.
 */
export function adapterRequirements(port: Port, resolved: ResolvedAdapter): AdapterRequirements {
  const githubIssues = isGithubIssuesAdapter(port, resolved)
  const mcpBacked = resolved.base === "mcp" || githubIssues
  const server = typeof resolved.options.server === "string" && resolved.options.server.length > 0 ? resolved.options.server : undefined
  let requiredTools: string[] = []
  if (githubIssues) requiredTools = [...GITHUB_ISSUES_TOOLS]
  else if (mcpBacked) requiredTools = toolsOf(resolved)
  return {
    ...(server !== undefined ? { server } : {}),
    requiredTools,
    githubIssues,
    mcpBacked,
  }
}
