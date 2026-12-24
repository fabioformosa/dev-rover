import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { openPrerequisiteProject } from "../../src/application/environment-project.ts"
import type { PrerequisiteProject } from "../../src/application/prerequisites.ts"
import { tempDir } from "./temp.ts"

export interface ProjectOptions {
  readonly config?: Record<string, unknown>
  readonly repoConfig?: Record<string, unknown>
  readonly origin?: string
  readonly userConfig?: Record<string, unknown>
  readonly env?: Record<string, string | undefined>
}

export const DISCOVERY_SECRET = "sentinel-discovery-secret"

export function discoveryConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tracker: {
      adapter: "mcp",
      options: {
        server: "tracker-mcp",
        note: "{env:DEV_ROVER_DISCOVERY_SECRET}",
        operations: {
          fetch: { tool: "get_issue" },
          transition: { tool: "move_issue" },
          comment: { tool: "comment_issue" },
          comments: { tool: "list_comments" },
        },
      },
    },
    ci: {
      adapter: "mcp",
      options: { server: "ci-mcp", operations: { find: { tool: "list_runs" } } },
    },
    forge: {
      adapter: "mcp",
      options: {
        server: "forge-mcp",
        operations: {
          pull: { tool: "get_pull" },
          commits: { tool: "get_commits" },
          diff: { tool: "get_diff" },
          comments: { tool: "get_comments" },
        },
      },
    },
    release: {
      adapter: "mcp",
      options: { server: "release-mcp", operations: { publish: { tool: "publish_release" } } },
    },
    run: { reviewers: ["code"] },
    drive_mode: { default: "cruise", eco: "fake/fast", cruise: "fake/alternate" },
    router: { model: "fake/fast" },
    ...overrides,
  }
}

/** A project directory with a .git config origin and configuration layers, without running git. */
export function makeProject(options: ProjectOptions = {}): { dir: string; root: string; project: PrerequisiteProject } {
  const root = tempDir("dev-rover-prerequisites-")
  const dir = path.join(root, "app")
  mkdirSync(path.join(dir, ".git"), { recursive: true })
  mkdirSync(path.join(dir, ".dev-rover"), { recursive: true })
  writeFileSync(path.join(dir, ".git", "config"), [
    "[core]",
    "\trepositoryformatversion = 0",
    "[remote \"origin\"]",
    `\turl = ${options.origin ?? "git@bitbucket.org:acme/app.git"}`,
    "",
  ].join("\n"))
  writeFileSync(path.join(dir, ".dev-rover", "config.jsonc"), JSON.stringify(options.config ?? discoveryConfig()))
  if (options.repoConfig) writeFileSync(path.join(dir, ".dev-rover", "repo.jsonc"), JSON.stringify(options.repoConfig))
  const env = { ...(options.env ?? {}), DEV_ROVER_DISCOVERY_SECRET: DISCOVERY_SECRET }
  const userConfigPath = path.join(root, "user-config.jsonc")
  if (options.userConfig) writeFileSync(userConfigPath, JSON.stringify(options.userConfig))
  const project = openPrerequisiteProject(dir, { env, userConfigPath })
  return { dir, root, project }
}
