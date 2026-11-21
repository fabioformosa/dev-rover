# Built-in presets

One folder per preset: `<name>/preset.jsonc` (schema: [`../schema/preset.schema.json`](../schema/preset.schema.json)).
A configuration uses it with `"adapter": "<name>"`; its `options` go over the preset's.

dev-rover looks for a preset, in order, in `<project>/.dev-rover/adapters/`, in the locations listed
in `adapters` (directories, or npm packages with a `presets/` folder), and here. See the
[integration reference](../docs/reference.md#integration-presets) for all bundled presets.

## GitHub Issues

Use the official GitHub MCP server with the `issues` toolset and its experimental
`issue_dependencies` feature enabled (for example, Insiders mode). Dependency reads are required:
the adapter fails if they are unavailable rather than treating a blocked issue as unblocked.
The server must allow issue reads and writes, including comments and dependencies.

```jsonc
{
  "tracker": {
    "adapter": "github-issues",
    "options": {
      "owner": "acme",
      "repo": "app",
      "state_labels": {
        "ready": "team:ready",
        "in_progress": "team:working"
      }
    }
  }
}
```

`server` defaults to `github`. State label overrides merge with the defaults:
`draft` → `status:draft`, `ready` → `status:ready`, `in_progress` → `status:in-progress`,
`in_review` → `status:in-review`, and `blocked` → `status:blocked`. Create those labels in the
repository. A new open issue with no state label is treated as `draft`; a closed issue is `done`.
Transitions preserve unrelated labels and `done` closes the issue. Other state names may be
configured with `tracker.states` and matching keys in `state_labels`; `done` must remain `done`.
Issue types supplied on creation must be enabled in the repository.

The preset uses a script adapter to paginate comments, sub-issues, and dependencies and load each
child's blockers; it calls the MCP directly without a model. Only issues, parents, children and
dependencies in the configured repository are supported. Moving a child to a different parent is
not supported. State changes replace the current label list, so concurrent label edits can race.

## GitHub Actions

Enable the `actions` toolset on the official GitHub MCP server and configure one workflow per
repository, for example:

```jsonc
{
  "ci": {
    "adapter": "github-actions",
    "options": { "owner": "acme", "repo": "app", "workflow": "ci.yml" }
  }
}
```

`server` defaults to `github` and can be overridden. The preset monitors only the configured
workflow's `push` runs for the branch and exact commit, examining the latest 100 runs. It does
not wait for other workflows; if several workflows are required, use a single aggregate workflow
or another adapter. The workflow must actually run on the pushed branch or the wait will time out.
