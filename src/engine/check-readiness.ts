import { deriveChecks } from "../config/derive.ts"
import type { CheckConfig } from "../config/index.ts"

/**
 * Whether a repository may enter a run, judged from its **main checkout** before a worktree exists.
 *
 * A check is a repository-entry requirement, not a launch question: read-only repositories need
 * none, and a repository the run modifies must have a committed `.dev-rover/repo.jsonc` that
 * declares its checks or an explicit empty list. The run proposes the content; the developer
 * writes and commits it on the base branch.
 */
export type CheckReadinessStatus = "ready" | "disabled" | "missing" | "derived" | "stale" | "uncommitted" | "custom"

export interface CheckReadiness {
  repo: string
  status: CheckReadinessStatus
  /** The checks the run would use: the declared ones, or the derived ones in a proposal. */
  checks: CheckConfig[]
  /** The checks the current build files derive. */
  derived: CheckConfig[]
  /** Where the effective checks come from: a file label, `detected: ...`, or `default`. */
  source: string
  /** True when the run must not create the worktree until the developer fixes the repository. */
  blocking: boolean
  /** What the human reads: what a check is, where to declare it, how to disable it, implications. */
  message: string
}

export interface CheckReadinessInput {
  repo: string
  /** How the human reads the repository; "the project" for the default repository. */
  label?: string
  /** The repository's main checkout, never a worktree. */
  dir: string
  /** Effective checks, from the configuration layers. */
  checks: CheckConfig[]
  /** The source of `checks`, as the config layer reports it. */
  source?: string
}

const CHECK_FILE = ".dev-rover/repo.jsonc"

/**
 * The readiness of one repository. The comparison is metadata only: the actual check command is
 * run by the run's check step, never by this preflight.
 */
export function checkReadiness(input: CheckReadinessInput): CheckReadiness {
  const derived = deriveChecks(input.dir).checks
  const label = input.label ?? input.repo
  const source = input.source ?? "default"
  const fromFile = source !== "default" && !source.startsWith("detected:")
  const declaredRuns = input.checks.map((check) => check.run)
  const derivedRuns = derived.map((check) => check.run)

  if (input.checks.length === 0 && fromFile) {
    return {
      repo: input.repo, status: "disabled", checks: [], derived, source, blocking: false,
      message: [
        `Checks of ${label} are explicitly disabled in ${source}: dev-rover runs no local check before the push or after the merge.`,
        "CI, if configured, is the only verification; if CI is `none`, there is no automated verification.",
      ].join("\n\n"),
    }
  }

  if (input.checks.length === 0) {
    if (derived.length > 0) {
      return {
        repo: input.repo, status: "derived", checks: derived, derived, source, blocking: true,
        message: [
          `The build files of ${label} derive local checks, but no ${CHECK_FILE} pins them.`,
          `Create ${input.dir}/${CHECK_FILE} in the main checkout, commit it on the base branch, and run the command again:`,
          code(derived),
          "The run will not create a worktree until the check is declared.",
        ].join("\n\n"),
      }
    }
    return {
      repo: input.repo, status: "missing", checks: [], derived, source, blocking: true,
      message: [
        `No check is declared for ${label} and no build file derives one.`,
        "A local check is the command that proves a change did not break the repository — tests, typecheck, lint or build — and dev-rover runs it from the repository root before every push and after the merge.",
        `Create ${input.dir}/${CHECK_FILE} in the main checkout, commit it on the base branch, and run the command again:`,
        code([{ id: "check", run: "npm test" }]),
        "For a Node project, `npm test`; for Gradle, `./gradlew check`; for Maven, `mvn -q verify`; for Make, `make test`.",
        'Use `"checks": []` if the repository has no local checks: dev-rover then runs none, and CI (if configured) is the only verification. If CI is `none`, there is no automated verification.',
      ].join("\n\n"),
    }
  }

  if (!fromFile) {
    return {
      repo: input.repo, status: "derived", checks: derived.length > 0 ? derived : input.checks, derived, source, blocking: true,
      message: [
        `The build files of ${label} derive local checks, but no ${CHECK_FILE} pins them.`,
        `Create ${input.dir}/${CHECK_FILE} in the main checkout, commit it on the base branch, and run the command again:`,
        code(derived.length > 0 ? derived : input.checks),
        "The run will not create a worktree until the check is declared.",
      ].join("\n\n"),
    }
  }

  if (sameRuns(declaredRuns, derivedRuns)) {
    return {
      repo: input.repo, status: "ready", checks: input.checks, derived, source, blocking: false,
      message: `Checks of ${label} are current: ${declaredRuns.join(", ")}.`,
    }
  }

  if (declaredRuns.every((run) => derivedRuns.includes(run))) {
    return {
      repo: input.repo, status: "stale", checks: input.checks, derived, source, blocking: true,
      message: [
        `The checks declared in ${source} for ${label} are stale.`,
        `Declared: ${declaredRuns.join(", ")}. The build files now derive: ${derivedRuns.join(", ")}.`,
        `Update ${input.dir}/${CHECK_FILE} (or ${source}) in the main checkout, commit it on the base branch, and run the command again.`,
        "The run will not create a worktree until the check is current.",
      ].join("\n\n"),
    }
  }

  return {
    repo: input.repo, status: "custom", checks: input.checks, derived, source, blocking: false,
    message: [
      `The checks declared in ${source} for ${label} are custom (${declaredRuns.join(", ")}) and cannot be compared with the build files.`,
      "Confirm they are current; dev-rover will use them but cannot detect when they become obsolete.",
    ].join("\n\n"),
  }
}

function sameRuns(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((run) => right.includes(run))
}

function code(checks: CheckConfig[]): string {
  return ["```jsonc", JSON.stringify({ checks }, null, 2), "```"].join("\n")
}
