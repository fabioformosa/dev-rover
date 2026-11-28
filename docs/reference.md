# dev-rover reference

## Commands

All commands start with `/dev-rover`. See the [workflow overview](../README.md#workflow) for how
`explore`, `plan`, and `run` fit together. Start each of those phases in a fresh session.

Every command gets a reply in the chat, including command errors. `explore` and `plan` start a
conversation; `setup` posts a startup message and asks questions through OpenCode's interactive forms
or in chat. The remaining commands use one model reply with no tools. `run` and `resume` acknowledge
the request in chat, then report progress as background notifications without calling the main
session's model again.

`config` masks common credential fields and values resolved from environment variables or files
before sending the report to the model.

| Command | What it does |
|---|---|
| [`/dev-rover explore new [<idea>]` or `/dev-rover explore <ID>`](#explore) | Turns a new idea or a large work item, such as an epic, into draft work items. |
| [`/dev-rover plan <ID>`](#plan) | Defines the spec for one work item and saves it in the work item’s description after you approve it. |
| [`/dev-rover run <ID> [flags]`](#run) | Implements, checks, and reviews a planned work item, or runs eligible work items in a container. |
| [`/dev-rover resume <ID>`](#resume) | Continues a stopped run from its last checkpoint. |
| [`/dev-rover setup`](#setup) | Creates or revises configuration interactively, then runs `doctor`. |
| [`/dev-rover doctor`](#doctor) | Checks whether configuration and integrations are ready to use. |
| [`/dev-rover init [--repo <path>]`](#init) | Generates configuration for a project or one repository. |
| `/dev-rover status [<ID>]` | Shows a run’s status board or lists active runs when no ID is supplied. |
| `/dev-rover stop <ID>` | Stops a run cleanly so it can be resumed later. |
| `/dev-rover config [<key>]` | Shows effective settings and where they came from. |
| `/dev-rover help [<topic>]` | Shows command help. |

See also: [Workflow configuration](#workflow-configuration) · [Integration presets](#integration-presets) · [Writing an extension](#writing-an-extension).

### Contextual help in OpenCode Desktop

While you compose a `/dev-rover` command in OpenCode Desktop, a **dev-rover help** pill appears above
the composer. Open it to see the help for the command in the draft: its positional arguments, its
flags, whether each value is required, and the accepted values or format. Drafts without a
`/dev-rover` command do not show the pill, and neither do shell-mode drafts: help applies to the
prompt composer only. A bare `/dev-rover` draft lists every command with its summary, read-only.

- **Draft value and configured value are separate.** A configuration-backed flag shows the value
  written in the draft, then the effective value from the current configuration and the file or
  default it came from. When the effective value cannot be established — the configuration is
  invalid, or a repository-dependent value cannot be read yet — the help says so and gives the
  reason. It never invents a default.
- **You choose the change.** Picking a value or using **Set** inserts or replaces only that argument
  or flag value and keeps the rest of the draft. A flag with a finite accepted set offers those
  values as buttons with their descriptions; a list flag takes comma-separated values from its set.
  An out-of-set value is refused with the reason and the draft stays as it was. Opening or using
  help never sends the command.
- **Unsafe drafts are left alone.** If the draft contains an `@` mention (whose identity a text
  rewrite could lose) or more than one `/dev-rover` command, the help stays readable but explains
  why it will not change the draft.
- **Release parameters are for `run` only.** The release logic supplies their names, so there is no
  fixed list. `--release.<name>` is accepted only by `/dev-rover run`; for that command the help
  shows and edits any parameters already in the draft or in `release.params`, and never guesses the
  rest. Other commands show no release-parameter section at all.
- **Nothing leaves your machine.** The help reads the composer's draft and your local configuration
  files only. It does not send either to a service.

The GUI contribution is built by `npm run build:gui` into `dist/gui-experimental.cjs`, which the
package maps as `./gui-experimental`; `npm run check` builds it before the tests.

### Work item IDs

`<ID>` is the identifier from your work item tracker, not an OpenCode session ID. Pass the value
without the angle brackets:

| Tracker | What to pass | Example |
|---|---|---|
| [Jira Cloud](#jira-cloud-jira) | The issue key. | `/dev-rover plan APP-42` |
| [GitHub Issues](#github-issues-github-issues) | The issue number in the configured repository, without `#`. | `/dev-rover plan 42` |
| [Local Markdown](#local-markdown-local-md) | The `id` in the Markdown file’s front matter, not the filename. The rover generates IDs like `DR-1` when it creates work items. | `/dev-rover plan DR-1` |

## Command flags

Flags change how a command runs. Only `run` and `init` accept flags; the tables for the other
commands show which arguments they accept instead.

### `explore`

Use `explore` to decide how to break down the work before writing a detailed spec. Start from a
new idea or give it the [ID of a large work item](#work-item-ids), such as an epic you want to
split into smaller items. The resulting work items are drafts. `explore` takes no flags.

| Argument | Effect |
|---|---|
| `new [<idea>]` | Starts from an idea. Leave the idea out if you want the rover to ask for it. |
| `<ID>` | Starts from a large, existing work item, such as an epic. |

### `plan`

`explore` asks **how should we split this work?** `plan` asks **what exactly should this one
work item deliver, and how will we verify it?** In a fresh `plan` session, you and the rover
define the spec using a [work item template](#work-item-templates), including scope and acceptance
criteria. Once you approve it, the rover saves the spec in the work item’s **description**: the
issue description in Jira or GitHub, or the description in the work item’s Markdown file with
`local-md`. `run` reads that spec from the work item, not from the chat. `plan` takes no flags.

| Argument | Effect |
|---|---|
| `<ID>` | The [ID](#work-item-ids) of one implementable work item, not the epic that contains it. You can plan an existing issue without running `explore` first. |

### `run`

Use `run` to implement, check, and review a planned work item or to run eligible work items from
a container. Pass the work item or container ID, followed by any overrides for this run.

For a new change, the rover starts a task branch from the latest `origin/main` (or the configured
target branch) and checks it out in a separate [Git worktree](../README.md#workflow). It prepares
the merge against the latest target branch in that worktree without switching or updating `main`
in your own checkout, then pushes the result to the target branch on `origin` (`origin/main`
when the target is `main`).

By default, the task branch is `dev-rover/{id}-{slug}`. For example, `APP-42` titled “Fix login
redirect” becomes `dev-rover/APP-42-fix-login-redirect`. Change **Task branch name** under
**Setup → Repository**, or set `vcs.branch` in `.dev-rover/config.jsonc`, for example
`"vcs": { "branch": "feature/{id}-{slug}" }`. `{id}` is the work item ID and `{slug}` is its
normalized title, truncated to 40 characters. Keep `{id}` so tasks with similar titles use
different branches. `vcs.main_branch` controls the merge target separately.

Use `--flag=value` or `--flag value` for flags that take a value. Pass comma-separated lists as
one argument. The defaults below apply when no configuration file sets a different value.
The project’s `limits` still apply.

| Flag | Values | Effect |
|---|---|---|
| `--drive-mode` | `manual`, `eco` (default), `cruise`, `expedition` | Sets the highest drive mode the router may use. `manual` uses the session’s model instead of the router. |
| `--human-review-point` | `before-merge` (default), `before-push`, `never` | Asks for approval before merging into `main`, after preparing the merge but before pushing to `origin/main`, or not at all. On a multi-stage route, `--legs` also controls when approval is requested. |
| `--legs` | `halt` (default), `nonstop` | On multi-stage routes, `halt` asks at every stage (before merge if the review point is `never`). `nonstop` asks only at the first stage, and that approval covers the route; with `never`, it does not ask. |
| `--review-gate` | `must-fix` (default), `all`, `none` | Makes only must-fix findings, all findings, or no reviewer findings trigger rework. Does not turn off independent checks or human approval. |
| `--reviewers` | Comma-separated `code`, `security`, `test` (default: all three), or `none` | Selects which reviewer roles run. |
| `--max-dev-turns` | Integer `1`–`10` (default: `3`) | Caps development turns, including the initial turn, before review can no longer send the change back for rework. |
| `--max-fix-turns` | Integer `0`–`10` (default: `3`) | Caps fix-forward attempts after CI fails on the target branch. |
| `--on-red-main` | `fix-forward` (default), `stop`, `revert` | Attempts a fix or stops on failed target-branch CI. `revert` is accepted but currently stops without reverting. |
| `--parallel-work-items` | Integer `1`–`10` (default: `1`) | Limits how many eligible work items from a container run at once. Dependencies still apply. |
| `--parallel-legs` | Integer `1`–`10` (default: `1`) | Limits how many independent stages of a multi-repo route run at once. |
| `--parallel-repos` | Integer `1`–`10` (default: `1`) | Limits how many repositories in a stage have separate development sessions running at once. |
| `--release.<name>` | A value string, e.g. `--release.kind=snapshot` | Passes a parameter to the configured release logic for stages marked `[release]`. Names start with a lowercase letter or digit and may also contain dashes and underscores. The adapter defines their meaning. |
| `--yes` | No value | Skips the launch confirmation only, not later approvals. |

### `resume`

Use `resume` to pick up a stopped run from its last checkpoint without starting over. It takes
one argument and no flags: the policy is saved when the run starts.

| Argument | Effect |
|---|---|
| `<ID>` | The work item or container whose run should continue. |

### `setup`

Run `/dev-rover setup`. You should see **dev-rover setup started** in chat before the first
interactive form. You don't need to run `init` first: if `.dev-rover/config.jsonc` is missing,
setup prepares the same starter configuration, detecting the target branch and local checks.

| Command | What it does |
|---|---|
| `/dev-rover setup` | Open the wizard with native OpenCode forms. |
| `/dev-rover setup chat` | Use chat instead if the form doesn't appear. In the same session, this replaces the open form and starts from the saved configuration. Run it again to repeat the current chat question. |
| `/dev-rover setup answer <value>` | Answer a chat question in the same session. Use `#1`, `#2`, and so on to select a listed option, or type a value for a free-text field. |
| `/dev-rover setup cancel` | Discard the open draft in the current session. |

Don't enter credentials in either mode; configure authentication in OpenCode. In chat mode, the
session model renders the prompts but doesn't decide what gets saved.

Choose **Full setup: all options (Recommended)**, the first option (`#1` in chat), to go
through every section. You can also choose a single section, go directly to the preview, or
(for an existing project) start from `doctor` warnings.
The questions follow your choices: `local-md` asks for a Markdown directory and ID prefix, while
Jira asks for the site, project key and workflow states. Each question explains what the setting
changes, **Keep current** shows the effective value, and free-text fields include an example.
Setup can read an existing work item through a supported tracker to verify its status and
acceptance criteria, without updating it.
The other guided sections cover repository checks, CI, release, policy, drive modes and templates.

Local checks run in the task's checkout to verify changes before merging. Setup proposes common
commands from the repository root without running them: declared npm scripts, Gradle's `check`
task (using the wrapper when available), Maven's `verify`, or an explicit Makefile `test` target.
It can't infer team-specific tasks, subprojects, flags, or external prerequisites. Keep the detected
commands if they fit; otherwise enter the commands your team already uses.

Setup previews the updated files and writes only after **Save and run doctor**. Dismissing a form
or discarding the draft leaves files unchanged. Setup preserves unrelated JSONC settings and doesn't
edit `config.local.jsonc`, `repo.jsonc`, or `opencode.jsonc`. If a local or repository override
controls a setting, setup tells you where to edit it. Advanced adapter mappings, per-repository
configuration and MCP authentication are still configured separately.

### `doctor`

Use `doctor` after setup or a configuration change to check settings, integrations, and
prerequisites before starting a run. After the detailed report, **What to fix** lists the
priority problems and the actions to take. `setup` includes the same report and summary after saving.

| Arguments | Flags |
|---|---|
| None | None |

### `init`

Use `init` to generate `.dev-rover/config.jsonc` without answering questions. It never overwrites
an existing configuration file. For guided changes, use [`setup`](#setup). In a multi-repo project, use
`--repo` to generate `.dev-rover/repo.jsonc` for a particular repository instead.
If the session model returns no text, dev-rover posts the result as a session notice instead.

| Flag | Value | Effect |
|---|---|---|
| `--repo` | Repository path | Configures that repository instead of the project. Use `--repo <path>` or `--repo=<path>`. |

## Workflow configuration

Configure shared project settings in `.dev-rover/config.jsonc`. A project groups one or more
repositories; repository-specific settings can go in `<repo>/.dev-rover/repo.jsonc`. User and
personal local configuration can also supply settings. See
[configuration layers](../README.md#how-do-team-settings-and-personal-settings-interact) and the
[configuration schema](../schema/config.schema.json) for constraints. The `$schema` URL for
project configuration is `https://dev-rover.ai/config.schema.json`. Use
`/dev-rover config [<key>]` to inspect effective values and their origins.

Keys below use dotted paths for nested JSON properties; `[]` denotes an array entry. Adapter
`options` and release parameters depend on the selected integration.

| Configuration | Purpose and supported values |
|---|---|
| `$schema` | JSON schema URL for editor validation and completion. |
| `tracker.adapter`, `tracker.options` | Select and configure the issue tracker; see [integration presets](#integration-presets). |
| `tracker.states` | Map logical states `draft`, `ready`, `in_progress`, `in_review`, `done`, and `blocked` to tracker states; `null` means comment only. |
| `tracker.entry_states`, `tracker.require_acceptance_criteria` | Set the logical states from which a run can start and whether acceptance criteria are required. |
| `tracker.comments`, `tracker.language` | Set the comment policy (`full`, `summary`, `none`) and the language used to draft work items. |
| `tracker.hierarchy.container_types` | Work item types that contain other items; the first is used by `explore`. |
| `forge.adapter`, `forge.options` | Select the forge adapter. Use `github` to open and track manually merged PRs on GitHub.com. |
| `ci.adapter`, `ci.options` | Select and configure CI monitoring; `none` disables it. See [integration presets](#integration-presets). |
| `release.adapter`, `release.options`, `release.params` | Select release logic and pass adapter-specific options and parameters for stages marked `[release]`. |
| `repos.catalog.<name>.path` | Associate a repository name with its path. |
| `repos.resolve[]` | Resolve repositories from a `field`, `label`, or `infer` rule, with optional `field` and `prefix`. |
| `vcs.main_branch`, `vcs.branch`, `vcs.commit_message` | Set the target branch, task branch, and commit message configuration. |
| `vcs.push_branch` | `true` (default) publishes the task branch to `origin`. `false` keeps it local and disallows PRs and task-branch CI. Resume a local-only run on the original machine. |
| `vcs.merge.mode`, `vcs.merge.strategy` | `local-push` (default) merges and pushes directly. `pull-request` opens or reuses a PR and waits for a manual merge. The forge's merge rules apply in PR mode. |
| `vcs.cleanup`, `vcs.worktrees` | Choose cleanup targets (`worktree`, `local-branch`, `remote-branch`) and the worktree directory relative to the project. |
| `checks[]` | Define checks with required `id` and `run`, optional `targeted`, `when` (`always` or `before-merge`), and `blocking`. |
| `explore.templates.container`, `explore.templates.item` | Choose [work item templates](#work-item-templates) for containers and individual items created by `explore`. |
| `explore.target_state` | Logical state assigned to work items created by `explore`; must be accepted by `plan.entry_states`. |
| `plan.templates` | Choose a [work item template](#work-item-templates) by type, with a fallback for any other type. |
| `plan.entry_states`, `plan.target_state` | Set accepted planning states and the state after planning; the target must be accepted by `tracker.entry_states`. |
| `policy.human_review_point`, `policy.legs` | Control human approval and whether multi-stage routes halt at each stage; see [`run` flags](#run). |
| `policy.review_gate`, `policy.reviewers`, `policy.max_dev_turns` | Control review findings that trigger rework, reviewer roles, and the development turn limit. |
| `policy.parallel.work_items`, `policy.parallel.legs`, `policy.parallel.repos` | Limit concurrent work items, independent stages, and repository development sessions (each `1`–`10`). |
| `policy.ci.run_on` | With CI enabled, defaults to `["branch", "main"]`: verify the pushed task branch before merge, and the target branch after merge. Set `["main"]` to monitor only after integration. `main` refers to `vcs.main_branch`. |
| `policy.ci.on_red_main`, `policy.ci.max_fix_turns` | Choose what happens on failed target-branch CI and limit fix-forward attempts; see [`run` flags](#run). |
| `policy.ci.queue_timeout`, `policy.ci.run_timeout` | Set CI wait limits as durations such as `60s`, `10m`, or `1h`. |
| `limits` | Project-only allowed values or numeric minimum and maximum for settings addressed by dotted path. |
| `drive_mode.default`, `drive_mode.eco`, `drive_mode.cruise`, `drive_mode.expedition` | Choose the default drive mode and model for each routed layer; model references use `provider/model` with optional `#variant`. |
| `escalation.enabled`, `escalation.after_failed_turns` | Enable model escalation after a number of failed turns, up to the run's drive mode. |
| `router.model` | Choose the classifier model, or `inherit` for the session model. |
| `adapters` | Additional directories or npm packages containing adapters or presets. |

### Branch CI and pull requests

If `branch` monitoring is enabled, the CI pipeline must run **on pushes** to remote branches matching
`vcs.branch`. For example, for `vcs.branch: "dev-rover/{id}-{slug}"`, configure GitHub Actions with:

```yaml
on:
  push:
    branches: [main, 'dev-rover/**']
```

Replace the target and task-branch pattern to match your configuration. A workflow triggered only by
`pull_request` cannot satisfy the pre-merge branch gate. dev-rover checks the exact SHA and attempts
fixes on the same task branch within `policy.max_dev_turns`; it does not merge past a missing build.
If the repository runs CI only on the target branch, set `policy.ci.run_on` to `["main"]`.

For a protected GitHub.com repository, install and authenticate GitHub CLI (`gh auth login`), then set:

```jsonc
{
  "forge": { "adapter": "github" },
  "vcs": { "merge": { "mode": "pull-request" } }
}
```

The preset uses the same repository as the Git `origin`. dev-rover publishes the task branch,
opens or reuses a PR, and shows the link in the run status. Merge the PR manually, then run
`/dev-rover resume <ID>`. dev-rover verifies the reviewed PR head and the commit that actually
landed, then runs any configured target-branch CI. In PR mode it never pushes directly to the
target branch, even if that CI fails. It leaves remote task-branch deletion to the forge.

For a local-only task branch, use `vcs.push_branch: false` with `local-push` and either
`policy.ci.run_on: ["main"]` or `ci.adapter: "none"`. This still pushes finished work to the
target branch. In a multi-repository project, `repo.jsonc` can select its own forge, require PR
mode, or override `vcs.push_branch`.

### Work item templates

A work item template is a Markdown file that defines the sections of a work item’s description.
`explore` uses work item templates for drafts and containers; `plan` uses them for the approved
spec. The defaults are:

| Phase | Applies to | Work item template |
|---|---|---|
| `plan` | Bug | [`builtin:bug`](../templates/bug.md) |
| `plan` | Any other work item type, including items with no type | [`builtin:work-item`](../templates/work-item.md) |
| `explore` | Container | [`builtin:initiative`](../templates/initiative.md) |
| `explore` | Individual draft | [`builtin:draft`](../templates/draft.md) |

In `plan.templates`, the required `"*"` key is the fallback for any type without its own entry.
`/dev-rover doctor` displays that fallback as `any`. Type names are matched case-insensitively.
Set a type-specific entry to `null` to remove it and use the fallback. To use a custom work item
template, put a Markdown file such as
`.dev-rover/templates/work-item-template.md` in the project and refer to it by its path
relative to `.dev-rover/`:

```jsonc
{
  "plan": {
    "templates": {
      "*": "templates/work-item-template.md",
      "bug": "builtin:bug"
    }
  }
}
```

## Integration presets

Integrations let the same workflow use your team’s issue tracker and monitor its CI runs. A preset
is a ready-made integration: you select it by name and supply details such as your Jira project
or Jenkins job. See the [integration preset catalog](integration-presets.md) for what each
integration supports.

Set `tracker.adapter` or `ci.adapter` in `.dev-rover/config.jsonc` and supply its `options`. Your
options override the preset defaults. For MCP-backed presets, set up the server and authentication
in OpenCode; `options.server` is the name you gave it there. Keep credentials out of shared
dev-rover config files and run `/dev-rover doctor` after making changes.

Set `ci.adapter` to `"none"` to skip CI monitoring. The default `release.adapter` is `"none"`;
use `command` or `skill` to connect an existing release process.

### Local Markdown (`local-md`)

Use `local-md` when you don’t have an external issue tracker. It stores each work item as a
Markdown file with YAML front matter for fields such as `id` and `status`. `/dev-rover init`
sets it up for you. To set or change its options, use the project’s `.dev-rover/config.jsonc`:

```jsonc
{
  "tracker": {
    "adapter": "local-md",
    "options": { "dir": "tasks", "prefix": "DR", "initial_status": "new" }
  }
}
```

All three options are optional; the example shows their defaults. `dir` is relative to the project
unless you give an absolute path.

### Jira Cloud (`jira`)

To use Jira Cloud for work items, add this to your project’s `.dev-rover/config.jsonc`:

```jsonc
{
  "tracker": {
    "adapter": "jira",
    "options": { "cloudId": "acme.atlassian.net", "project": "APP", "site": "acme.atlassian.net" },
    "states": { "ready": "Ready for Development", "in_progress": "In Progress", "done": "Done" },
    "hierarchy": { "container_types": ["Epic"] }
  }
}
```

- Required: `cloudId` (site UUID, hostname, or URL) and `project` (the key for issues created by `explore`).
- Optional: `server` defaults to `atlassian-jira`; `issue_type` defaults to `Story` for new issues
  with no explicit type; `site` is the hostname used to build issue links.
- Map the rover’s states to your Jira status names with `tracker.states`. Jira transitions are
  selected by destination status, not transition name. Set `tracker.hierarchy.container_types`
  for the issue types that hold child work items.

### GitHub Issues (`github-issues`)

To use GitHub Issues and map the rover’s `ready` state to your own label, add this to your project’s
`.dev-rover/config.jsonc`:

```jsonc
{
  "tracker": {
    "adapter": "github-issues",
    "options": { "owner": "acme", "repo": "app", "state_labels": { "ready": "team:ready" } }
  }
}
```

- Required: `owner` and `repo`. `server` defaults to `github`. Enable the `issues` toolset and the
  `issue_dependencies` feature on the GitHub MCP server. For a remote server, add
  `"X-MCP-Features": "issue_dependencies"` to that server's `headers` in `opencode.json(c)`.
  If the header already exists, append `issue_dependencies` to its comma-separated list. For a
  local server, add `issue_dependencies` to `GITHUB_FEATURES`.
  Run `/reload` and `/dev-rover doctor` to check that OpenCode exposes the required issue,
  comment, and dependency tools. The preset needs write access, not a read-only server.
- `state_labels` overrides individual label names. Defaults are `status:draft`, `status:ready`,
  `status:in-progress`, `status:in-review`, and `status:blocked`; create the labels in the
  repository. An open issue without a state label is treated as `draft`; a closed issue is `done`.
  Transitions to `done` close the issue.
- Use `tracker.states` with matching `state_labels` keys for custom state names; `done` must
  remain `done`.

### Jenkins (`jenkins`)

To monitor a Jenkins multibranch job, add this to your project’s `.dev-rover/config.jsonc`:

```jsonc
{
  "ci": {
    "adapter": "jenkins",
    "options": { "job": "Platform/App", "poll": 60 }
  }
}
```

- Required: `job`, the multibranch job path. In a multi-repo project, keep `ci.adapter` in the
  project config and put each job path under `ci.options.job` in that repository’s
  `.dev-rover/repo.jsonc`.
- Optional: `server` defaults to `jenkins`; `poll` defaults to 60 seconds. Set
  `policy.ci.queue_timeout` and `policy.ci.run_timeout` to control how long to wait.

### GitHub Actions (`github-actions`)

To monitor a workflow in GitHub Actions, add this to your project’s `.dev-rover/config.jsonc`:

```jsonc
{
  "ci": {
    "adapter": "github-actions",
    "options": { "owner": "acme", "repo": "app", "workflow": "ci.yml" }
  }
}
```

- Required: `owner`, `repo`, and `workflow`. `server` defaults to `github`; `poll` defaults to 30
  seconds. Enable the `actions` toolset on the GitHub MCP server and use `policy.ci.queue_timeout`
  and `policy.ci.run_timeout` to adjust the wait.
- In a multi-repo project, keep `ci.adapter` in the project config and put repository-specific
  `ci.options` in each repository’s `.dev-rover/repo.jsonc`.
- Set `workflow` to the workflow you want to monitor, for example `ci.yml`. It must run on
  pushes to the target branch.

The remote GitHub MCP does not expose the `actions` toolset by default. If `doctor` reports missing
tools for this preset, add the following entry under `mcp.servers.github.headers` (replace `github`
if you configured a different server name):

```json
"X-MCP-Toolsets": "context,issues,pull_requests,repos,users,actions"
```

Edit the `opencode.json` or `opencode.jsonc` that defines the server: check the project root, its
`.opencode/` directory, or `~/.config/opencode/` for the global configuration. If you already set
this header, append `actions` to its list instead of replacing it. For a local GitHub MCP server,
add `actions` to `GITHUB_TOOLSETS` or `--toolsets` instead. Then run `/dev-rover doctor` again.

## Writing an extension

An extension connects a tool or release process that the bundled presets don’t cover. As described
in [Adapt it to your needs](../README.md#adapt-it-to-your-needs), you can do this without changing
dev-rover’s source or adding workflow phases. The supported adapter contracts are **issue tracker**,
**CI**, and **release**.

### Map an existing MCP tool or CLI

Suppose your company runs builds on an internal CI service. After pushing a commit, you want the
rover to wait for **that commit’s build** before closing the issue, rather than assume the latest
green build is yours. Your team already has an `internal-ci` CLI that can look up a build by
commit, so you only need a mapping.

Save this preset in the project at `.dev-rover/adapters/internal-ci/preset.jsonc`. It tells the
rover which command to call and how to translate the CLI’s JSON fields into the fields it expects.
In this example, the CLI returns an array (empty if the build hasn’t appeared yet) with `state`
values `queued`, `running`, or `completed`, and an `outcome` such as `success` or `failure`.

```jsonc
{
  "port": "ci",
  "extends": "command",
  "options": {
    "poll": 15,
    "operations": {
      "find": {
        "run": "internal-ci runs --commit {sha} --json",
        "map": { "id": "buildId", "sha": "commit", "status": "state", "result": "outcome" }
      }
    }
  }
}
```

Select it in the project’s `.dev-rover/config.jsonc`:

```jsonc
{
  "ci": { "adapter": "internal-ci" }
}
```

If the service has an MCP server instead of a CLI, use `"extends": "mcp"`, set `options.server`,
and replace `run` with a `tool` and its `args`. Use `select` and `map` (JSONata expressions) to
reshape responses, or `steps` when an operation requires more than one call. CLI operations receive
their input as JSON on stdin by default and can return JSON on stdout.

- **Tracker:** map `fetch`, `transition`, `comment`, and `comments`. Add `create`, `update`,
  `children`, and `link` for planning and organizing work items as needed. See the
  [tracker operation contract](../src/adapters/tracker-ops.ts).
- **CI:** map `find` to look up the pushed commit. Return its `sha` when available so the rover can
  verify it. Optionally map `status` to poll a specific run and `logs` to retrieve failure details.
  See the [CI operation contract](../src/adapters/ci-ops.ts).
- **Release:** for an MCP mapping, provide `publish` and optionally `check` and `preview`. A
  release `command` takes `options.publish` and optional `options.check` and `options.preview` as
  shell commands. A release `skill` takes `options.skill`, the name of an installed skill. See the
  [release adapter contracts](../src/adapters/release.ts) for inputs, outputs, and options.

### Write a script adapter

Say that same project needs both a build and a test pipeline to pass, but the CI service reports
them separately. Use a TypeScript or JavaScript adapter to wait for both results for the same
commit and report one outcome to the rover. To use this approach instead of the CLI mapping
above, put the following in `.dev-rover/adapters/internal-ci/preset.jsonc`:

```jsonc
{
  "port": "ci",
  "extends": "script",
  "options": { "module": "./ci.ts" }
}
```

Put `ci.ts` next to `preset.jsonc`. Export a default factory function,
`(options, context) => ({ ... })`, that returns the methods of the corresponding
[adapter contract](../src/engine/types.ts): `TrackerPort`, `CiPort` (`waitFor`), or `ReleasePort`
(`publish` plus optional `check` and `preview`). In the CI example, `waitFor` receives the
repository, branch, and commit SHA. Return success only once both pipelines pass for that SHA.
The factory can use `context.shell` or `context.callTool(server, tool, args)` in the plugin.
Release implementations should be idempotent for the same repository and commit.

Keep a preset under `.dev-rover/adapters/<name>/preset.jsonc`, or share it via `adapters` in the
project configuration. dev-rover searches the project’s adapters first, then the configured
`adapters` directories or installed npm packages with a `presets/` directory, then its bundled
presets. See the [preset schema](../schema/preset.schema.json).
