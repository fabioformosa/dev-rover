export interface ConfigIssue {
  /** Layer label: a file, "default", or "flag --x". */
  source: string
  /** Dotted config path, when the issue concerns one key. */
  path?: string
  message: string
}

export class ConfigError extends Error {
  readonly issues: ConfigIssue[]

  constructor(issues: ConfigIssue[]) {
    super(issues.map(format).join("\n"))
    this.name = "ConfigError"
    this.issues = issues
  }
}

function format(issue: ConfigIssue): string {
  return issue.path ? `${issue.source}: ${issue.path}: ${issue.message}` : `${issue.source}: ${issue.message}`
}

/** Validation issues on one line, for a stop message that names them all. */
export function formatConfigIssues(issues: readonly ConfigIssue[]): string {
  return issues.map(format).join("; ")
}
