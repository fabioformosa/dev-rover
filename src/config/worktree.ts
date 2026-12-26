import { existsSync } from "node:fs"
import path from "node:path"
import type { ConfigIssue } from "./errors.ts"
import { evaluateConfig, type LoadOptions } from "./load.ts"
import type { CheckConfig } from "./types.ts"

/** What resolving a repository's checks from a task worktree answers. */
export type WorktreeChecksResolution =
  | {
    ok: true
    /** The effective checks of the layering with the worktree as repository directory. */
    checks: CheckConfig[]
    /** True when the worktree working tree has a `.dev-rover/repo.jsonc` layer, even without checks. */
    hasRepositoryFile: boolean
    /** The worktree's `.dev-rover/repo.jsonc` path. */
    file: string
    warnings: string[]
  }
  | {
    ok: false
    /** The worktree's `.dev-rover/repo.jsonc` path (or the file the issues name). */
    file: string
    issues: ConfigIssue[]
  }

export interface WorktreeChecksInput extends Omit<LoadOptions, "repoDir" | "repoName"> {
  /** The task worktree's working tree: derived checks and `.dev-rover/repo.jsonc` come from here. */
  worktree: string
  /** The repository name, for the hub layer `.dev-rover/repos/<name>.jsonc` read from the main project. */
  repoName?: string
}

/**
 * Effective checks of a repository, read from a task worktree's working tree with the normal
 * configuration layering: the project, local and hub layers still come from the main project
 * directory, while derived checks and `.dev-rover/repo.jsonc` come from the worktree (uncommitted
 * edits included: the same content the fingerprint and the reviewers see).
 *
 * Precedence for checks after preflight: the worktree's `.dev-rover/repo.jsonc` is the single
 * source of truth. Launch answers (`state.answers[repo].checks`) apply only when the worktree has
 * no `.dev-rover/repo.jsonc` layer at all (legacy runs); when the file exists, the file wins and
 * differing launch answers are ignored with a warning emitted by the run. A missing
 * `.dev-rover/repo.jsonc` simply means no repository layer: normal layering falls through to
 * project/derived checks. An unreadable, malformed or invalid file returns `ok: false` with the
 * file and validation issues, never a silent fallback to the main checkout's list.
 */
export function resolveWorktreeChecks(input: WorktreeChecksInput): WorktreeChecksResolution {
  const file = path.join(input.worktree, ".dev-rover", "repo.jsonc")
  const hasRepositoryFile = existsSync(file) || input.fileContents?.has(file) === true
  const evaluated = evaluateConfig({
    projectDir: input.projectDir,
    ...(input.overrides ? { overrides: input.overrides } : {}),
    ...(input.userConfigPath !== undefined ? { userConfigPath: input.userConfigPath } : {}),
    ...(input.env ? { env: input.env } : {}),
    ...(input.onSubstitution ? { onSubstitution: input.onSubstitution } : {}),
    ...(input.fileContents ? { fileContents: input.fileContents } : {}),
    repoDir: input.worktree,
    ...(input.repoName ? { repoName: input.repoName } : {}),
  })
  if (!evaluated.ok) return { ok: false, file: evaluated.files.repo ?? file, issues: evaluated.issues }
  // Once the worktree declares its own checks list, that layer is the repository's complete declared
  // list: lower layers must not add back checks the branch removed or renamed (main merges normal
  // config layers by check id). A repository file without a `checks` key keeps normal layering.
  const repositoryChecks = evaluated.layers.repo?.checks
  const checks = Array.isArray(repositoryChecks) ? structuredClone(repositoryChecks as CheckConfig[]) : evaluated.config.checks
  return { ok: true, checks, hasRepositoryFile, file: evaluated.files.repo ?? file, warnings: evaluated.warnings }
}
