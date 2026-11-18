/** Lowest configuration layer. Everything a team does not set comes from here. */
export function defaults(): Record<string, unknown> {
  return {
    tracker: {
      options: {},
      states: {},
      entry_states: ["ready", "in_progress"],
      require_acceptance_criteria: true,
      comments: "summary",
      language: "en",
    },
    forge: { adapter: "none", options: {} },
    ci: { adapter: "none", options: {} },
    vcs: {
      branch: "dev-rover/{id}-{slug}",
      commit_message: "{type}({id}): {summary}",
      merge: { mode: "local-push", strategy: "ff-or-merge" },
      cleanup: ["worktree", "local-branch", "remote-branch"],
    },
    checks: [],
    policy: {
      drive: "manual",
      human_review_point: "before-merge",
      review_gate: "must-fix",
      reviewers: ["code", "security", "test"],
      max_dev_turns: 3,
      ci: {
        run_on: ["main"],
        on_red_main: "fix-forward",
        max_fix_turns: 3,
        queue_timeout: "10m",
        run_timeout: "60m",
      },
    },
    limits: {},
    drive_modes: { manual: { "*": "inherit" } },
    escalation: { enabled: true, after_failed_turns: 1, ceiling: "expedition" },
    adapters: [],
  }
}
