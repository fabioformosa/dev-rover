import type { DevRoverConfig } from "./types.ts"

export function workflowProblem(config: DevRoverConfig): string | undefined {
  if (config.vcs.merge.mode === "pull-request" && !config.vcs.push_branch) {
    return `pull requests require vcs.push_branch: true`
  }
  if (config.ci.adapter !== "none" && config.policy.ci.run_on.includes("branch") && !config.vcs.push_branch) {
    return `branch CI requires vcs.push_branch: true; set policy.ci.run_on to ["main"] for a local-only branch`
  }
  if (config.vcs.merge.mode === "pull-request" && config.forge.adapter === "none") {
    return `pull-request mode requires a PR-capable forge adapter (for GitHub, set forge.adapter to "github")`
  }
}
