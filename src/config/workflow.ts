import type { DevRoverConfig } from "./types.ts"

/** Every workflow combination the engine refuses, in a stable order. */
export function workflowProblems(config: DevRoverConfig): string[] {
  const problems: string[] = []
  if (config.vcs.merge.mode === "pull-request" && !config.vcs.push_branch) {
    problems.push(`pull requests require vcs.push_branch: true`)
  }
  if (config.ci.adapter !== "none" && config.run.ci.run_on.includes("branch") && !config.vcs.push_branch) {
    problems.push(`branch CI requires vcs.push_branch: true; set policy.ci.run_on to ["main"] for a local-only branch`)
  }
  if (config.vcs.merge.mode === "pull-request" && config.forge.adapter === "none") {
    problems.push(`pull-request mode requires a PR-capable forge adapter (for GitHub, set forge.adapter to "github")`)
  }
  return problems
}

export function workflowProblem(config: DevRoverConfig): string | undefined {
  return workflowProblems(config)[0]
}
