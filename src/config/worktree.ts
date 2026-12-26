import { existsSync } from "node:fs"
import path from "node:path"
import type { ConfigIssue } from "./errors.ts"
import { evaluateConfig, type LoadOptions } from "./load.ts"
import { redactIssueMessage, redactSubstitutions } from "./redact.ts"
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
 * edits included: the same content the fingerprint and the reviewers see). Checks merge by id
 * across detected, hub and repository layers exactly as `evaluateConfig` resolves them, and only
 * the validated effective entries are returned: a shadowed duplicate id or an over-ceiling timeout
 * never reaches the run.
 *
 * Precedence for checks after preflight: the worktree's `.dev-rover/repo.jsonc` is the single
 * source of truth. Launch answers (`state.answers[repo].checks`) apply only when the worktree has
 * no `.dev-rover/repo.jsonc` layer at all (legacy runs); when the file exists, the file wins and
 * differing launch answers are ignored with a warning emitted by the run. A missing
 * `.dev-rover/repo.jsonc` simply means no repository layer: normal layering falls through to
 * project/derived checks. An unreadable, malformed or invalid file returns `ok: false` with the
 * file and validation issues, never a silent fallback to the main checkout's list. Because the
 * worktree file is branch content, resolved env and file substitution values are redacted from
 * returned issues and warnings, and `${file:...}` references are confined to files under the
 * worktree.
 */
export function resolveWorktreeChecks(input: WorktreeChecksInput): WorktreeChecksResolution {
  const file = path.join(input.worktree, ".dev-rover", "repo.jsonc")
  const hasRepositoryFile = existsSync(file) || input.fileContents?.has(file) === true
  const substitutions = new Set<string>()
  const evaluated = evaluateConfig({
    projectDir: input.projectDir,
    ...(input.overrides ? { overrides: input.overrides } : {}),
    ...(input.userConfigPath !== undefined ? { userConfigPath: input.userConfigPath } : {}),
    ...(input.env ? { env: input.env } : {}),
    ...(input.fileContents ? { fileContents: input.fileContents } : {}),
    onSubstitution: (value) => {
      if (value) substitutions.add(value)
      input.onSubstitution?.(value)
    },
    repoDir: input.worktree,
    confineRepositoryFilesTo: input.worktree,
    ...(input.repoName ? { repoName: input.repoName } : {}),
  })
  const values = [...substitutions]
  if (!evaluated.ok) {
    const issues = evaluated.issues.map((issue) => ({
      ...issue,
      source: redactSubstitutions(issue.source, values),
      ...(issue.path !== undefined ? { path: redactSubstitutions(issue.path, values) } : {}),
      message: redactIssueMessage(issue, values),
    }))
    return { ok: false, file: evaluated.files.repo ?? file, issues }
  }
  const warnings = evaluated.warnings.map((warning) => redactSubstitutions(warning, values))
  return { ok: true, checks: evaluated.config.checks, hasRepositoryFile, file: evaluated.files.repo ?? file, warnings }
}
