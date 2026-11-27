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
      hierarchy: { container_types: ["epic"] },
    },
    forge: { adapter: "none", options: {} },
    ci: { adapter: "none", options: {} },
    release: { adapter: "none", options: {}, params: {} },
    repos: { discovery: { roots: ["."], depth: 8, descend_into_repos: false } },
    vcs: {
      branch: "dev-rover/{id}-{slug}",
      push_branch: true,
      commit_message: "{type}({id}): {summary}",
      merge: { mode: "local-merge", strategy: "ff-or-merge" },
      cleanup: ["worktree", "local-branch", "remote-branch"],
      worktrees: "../worktrees",
    },
    checks: [],
    explore: {
      templates: { container: "builtin:initiative", item: "builtin:draft" },
      target_state: "draft",
    },
    plan: {
      templates: { "*": "builtin:work-item", bug: "builtin:bug" },
      entry_states: ["draft", "ready", "in_progress", "blocked"],
      target_state: "ready",
    },
    run: {
      human_review_point: "before-merge",
      legs: "halt",
      review_gate: "must-fix",
      reviewers: ["code", "security", "test"],
      max_dev_turns: 3,
      max_check_fixes: 3,
      local_checks: "on",
      parallel: { work_items: 1, legs: 1, repos: 1 },
      ci: {
        run_on: ["branch", "main"],
        on_red_main: "fix-forward",
        max_fix_turns: 3,
        queue_timeout: "10m",
        run_timeout: "60m",
      },
    },
    limits: {},
    drive_mode: { default: "eco" },
    escalation: { enabled: true, after_failed_turns: 1 },
    router: {},
    adapters: [],
  }
}
