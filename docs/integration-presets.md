# Integration presets

dev-rover ships four presets for external systems: Jira Cloud and GitHub Issues for work items,
and Jenkins and GitHub Actions for CI. You can also track work items in local Markdown without an
external service. Choose a tracker and optionally a CI integration; they don’t have to come from
the same provider.

## Issue trackers

All trackers support the shared [workflow settings](reference.md#workflow-configuration): choose
which states a run can start from, whether acceptance criteria are required, which work item
types are containers, the comment policy, and the language used to draft work items. The options
below are specific to each integration.

### Local Markdown

- Store work items as Markdown files with YAML front matter. Keep them in `tasks/` or choose
  another directory, relative to the project or absolute. No server or credentials are needed.
- Choose the prefix for generated IDs (`DR` by default, as in `DR-1`) and the status new files
  start with (`new` by default), before `explore` moves them to its configured target state.
- Use dev-rover’s state names in the files or map them to your own names.
- `capture` asks no fields: Markdown work items have no sprint or assignee to place them.
  A non-empty `capture.fields` is rejected at load.

[Configure Local Markdown in the reference](reference.md#local-markdown-local-md).

### Jira Cloud

- Select the Jira Cloud site by UUID, hostname, or URL, and choose the Jira project where
  `explore` creates issues. Optionally supply a hostname for clickable issue links.
- Choose the Atlassian MCP server configured in OpenCode (`atlassian-jira` by default) and
  the type used for issues created without an explicit type (`Story` by default).
- Map dev-rover states to your Jira statuses, or leave a state without an automatic
  transition. Transitions are matched by destination status, not by transition name. Choose which
  Jira issue types act as containers, such as Epic.
- Work item descriptions travel as `markdown` (the default) or, with
  `description_format: "html"`, as the Atlassian HTML the Jira editor renders best: `plan` and
  `explore` then write panels, task lists and the other documented shapes, and the four `*-html`
  [work item templates](reference.md#work-item-templates) show them (Summary as an info panel in
  the work-item one). Reading accepts both forms, so a Markdown description still parses. Comments
  stay Markdown.
- `capture` asks for the parent issue key, the assignee, the sprint (by name, numeric ID, or
  `active`), and the optional board (a name or numeric board ID), and sends `parent`, `assignee`,
  and the resolved `assignToSprint` to `createJiraIssue`. Replace the list per project to ask fewer
  fields or to name that project’s sprints.
- Set `tracker.options.board` for a default board; it applies when the capture answer or creation
  input names no board, and an explicit answer wins. `sprint: "active"` resolves to the numeric ID
  of the board’s active sprint, or automatically to the only matching Scrum board with an active
  sprint when no board is given. Without a board, an exact sprint name or numeric ID is passed
  unchanged with no lookup; with a board, it is resolved only on that board. Ambiguous or unmatched
  boards and sprints, and competing boards with active sprints, fail before any issue is created
  and name the unresolved value or candidates (with board IDs), so a board can be provided.
- A board without a sprint performs no lookup. A sprint that Jira could not assign after a
  successful creation is reported as a `sprint not assigned` warning, without retrying the creation.
- The board and sprint lookups follow paginated `data.values` responses (`startAt`, `total`,
  `isLast`) through every page before resolving the board and sprint, keeping `state: "all"` for
  sprints, so a board with many sprints still finds its active sprint or a later-page name or ID and
  duplicates across pages remain visible. Legacy response shapes (bare arrays, `data.boards`,
  `data.boards.values`, top-level `values`, `data.sprints`) remain accepted, and malformed or
  stalled pagination fails before `createJiraIssue` is called. The reusable `pagination` step
  declaration is documented in the [reference](reference.md#paginate-a-collection).

[Configure Jira Cloud in the reference](reference.md#jira-cloud-jira).

### GitHub Issues

- Choose the owner and repository to track, and the official GitHub MCP server configured in
  OpenCode (`github` by default). Enable its issue tools and dependency feature. The integration
  requires access to read and write issues, comments, and dependencies; it fails if dependency
  reads are unavailable rather than assuming an issue is unblocked.
- Create the default workflow labels (`status:draft`, `status:ready`, `status:in-progress`,
  `status:in-review`, `status:blocked`) or replace individual labels with your own. Each state
  needs a distinct label. You can also map dev-rover states to custom state names with matching
  labels. An open issue without a state label is treated as a draft; closing an issue marks
  it done, so no “done” label is needed. State changes preserve unrelated labels.
- Choose which issue types act as containers. Any type used when creating issues must be enabled
  in the repository. Issues, parents, children, and dependencies must be in the configured
  repository, and an existing child cannot be moved to another parent by the integration.
- `capture` asks for an assignee (a GitHub login) and sends it as `assignees` to `issue_write`; it
  also accepts a `milestone` title, sent as `milestone` after `milestones` maps the title to its
  number. Declaring any other capture key fails at load because this adapter consumes only those
  two. A milestone field with a `default` places every issue in it — typed captures, `explore`, and
  its containers — unless a creation names another value.

[Configure GitHub Issues in the reference](reference.md#github-issues-github-issues).

## CI monitoring

CI monitoring is optional. When enabled, dev-rover monitors the pushed task branch before merging
and the target branch after merging by default. See [branch CI and pull requests](reference.md#branch-ci-and-pull-requests)
for pipeline triggers and the target-only opt-out. For both presets you can set separate limits for waiting for a run
to start and for a running job to finish. Several pipelines can be monitored per repository: CI is
green only when all of them are. See the [CI workflow settings](reference.md#workflow-configuration)
and the individual configuration examples below.

### Jenkins

- Choose the Jenkins multibranch jobs by their full paths, including any folders, or as rules with
  `{repo}` for every repository, and the Jenkins MCP server configured in OpenCode (`jenkins` by
  default). With `search_if_no_match`, a job off the rule is found by the repository’s `origin`.
- Set how often dev-rover polls Jenkins (every 60 seconds by default).
- The job must build the pushed branch and log `Obtained [<path>/]Jenkinsfile from <sha>` (the
  Jenkinsfile at the root or in a subfolder) so dev-rover can match the build to the pushed commit.
  A newer build for a different commit does not count.

[Configure Jenkins in the reference](reference.md#jenkins-jenkins).

### GitHub Actions

- The owner and repository come from `origin`. By default every workflow the push triggers is
  monitored; list workflow files to monitor only those. Choose the official GitHub MCP server
  configured in OpenCode (`github` by default) and enable its Actions tools.
- Set how often dev-rover polls GitHub (every 30 seconds by default).
- The workflows must run on `push` for the monitored branches. dev-rover checks the latest 100 runs
  returned for the branch and looks for the exact pushed commit.

[Configure GitHub Actions in the reference](reference.md#github-actions-github-actions).

## Pull requests

The `github` forge preset opens and tracks pull requests on GitHub.com using the authenticated GitHub
CLI. It does not use the GitHub MCP connection used by the tracker and CI presets. A person merges
the PR on GitHub; dev-rover checks its result when the run resumes. The same preset lets
[`/dev-rover pr <number|url>`](reference.md#pr) read a pull request of the configured origin, whoever
opened it and wherever its head branch lives: a fork is read through the base repository, and its
own repository is named in the report. On an open pull request it also offers the verdicts it
declares — approve, request changes, comment, merge and close — each behind one confirmation, and
records the one the human confirms against the head it answered. `forge.options.merge_method` picks
merge, squash or rebase for a merge; the default is a merge commit.

If you need to change how an MCP-backed preset calls tools or interprets their responses, you can
override its operation mappings. For custom integrations or release logic, see
[Writing an extension](reference.md#writing-an-extension).

### Bitbucket Cloud

Two presets read, review, comment on and decide Bitbucket Cloud pull requests through an MCP server
configured in OpenCode — there is no CLI to install.

`atlassian-bitbucket` uses Atlassian's official MCP server (the Atlassian Rovo server), which
exposes pull requests through three meta-tools and returns a trimmed payload. Select it with
`"forge": { "adapter": "atlassian-bitbucket", "options": { "cloudId": "your-site" } }`: `cloudId` is
required and `server` defaults to `atlassian-jira`. It composes the pull request from the pull
request and the branch ref list, derives the changed files from the diff (there is no diffstat), and
reads a merged pull request without its head or merge commit — the run then lands the commit it
recorded before the merge. The menu is approve, request changes, comment, merge and close; revoking
an approval or a request-changes is not offered because the server has no such operation. A merged
pull request whose source branch was deleted is refused by `/dev-rover pr` (no operation exposes its
head commit), an existing inline comment reads back without its line, and a fork reads as non-fork.

`bitbucket-community` uses a third-party MCP server that mirrors the Bitbucket Cloud API — one tool
per API operation, returning the API objects untrimmed. Select it with
`"forge": { "adapter": "bitbucket-community", "options": { "server": "bitbucket" } }`. This is the
preset earlier versions shipped as `bitbucket`, which no longer resolves.

For both, the workspace and the repository slug come from `origin`, which must be a Bitbucket Cloud
one (`bitbucket.org` over HTTPS or SSH, `ssh.bitbucket.org` over SSH); a Server or Data Center origin
is refused when the forge is created. The actions the menu offers are exactly the operations the map
declares. Approve and merge stay two primitives, because Bitbucket treats them separately: `merge`
approves and then merges, and when the merge fails the line says the approval stands. A merge follows
`vcs.merge.strategy` — `ff-or-merge` is a merge commit and `squash` a squash; `rebase` is refused
because Bitbucket Cloud has no rebase merge. Doctor reports the server, the site, the Cloud origin,
the declared actions and the meta-operations, and names a capability the server does not provide.
Credentials belong to the MCP server.

[Configure Bitbucket Cloud in the reference](reference.md#bitbucket-cloud).

### GitLab.com

The `gitlab` forge preset reads, reviews, comments on and decides GitLab.com merge requests through
the GitLab MCP server you configure in OpenCode — there is no CLI to install and no token in
dev-rover's files. Select it with `"forge": { "adapter": "gitlab", "options": { "server": "gitlab" } }`:
the project comes from `origin`, HTTPS (`https://gitlab.com/<path>`) or SSH
(`git@gitlab.com:<path>`), nested groups included. Only gitlab.com is accepted: a self-managed or
Dedicated origin is refused when the forge is created with one line naming the limit. Enable the
server's `merge_requests` and `core` toolsets.

The actions the menu offers are exactly the actions the mapped operations declare: approve, request
changes, comment, merge and close; the preset also maps revoke approval, which request changes uses
and doctor reports. Leave `merge` out and merge does not exist; doctor names the capability the map
leaves out or the server does not provide. Approve and merge carry the confirmed
head as `sha`, so a moved head is refused by GitLab with its own message. Close is a state update
and comment is a note. GitLab has no request-changes state: the action posts a note opening with a
fixed English line and revokes the caller's approval when one stands; when the note succeeds and the
revocation fails, the line says the comment stands and the approval remains, and the record keeps
only the note. GitLab refuses an approval from the merge request's own author by default: the
refusal is reported, not worked around.

A merge follows `forge.options.merge_method`: `merge` (no squash, the default) or `squash`;
`rebase` is refused when the adapter is created, naming the key and the two accepted values, because
GitLab decides rebase at project level. A publication is one `submit_review` call with the anchored
findings as inline comments and the rest in the summary. The server takes at most twenty inline
comments per call and cannot address a renamed file through that call: those findings are named in
the summary instead. A refused call publishes nothing, names the refused anchors and writes no
record. Doctor reports the server, the GitLab.com project, the declared actions and the missing
toolset, and credentials belong to the MCP server.

[Configure GitLab.com in the reference](reference.md#gitlabcom).
